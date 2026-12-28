// The cache keepalive: in a pause of a main interactive session, a one-word fork just before the prompt
// cache expires keeps it warm for the next turn; when the profile's window ends (or a blackout starts), it
// compacts (5m, context over the floor) or lets the cache expire. Each step is one JSON line of
// <claude dir>/claude-deck/keepalive/<session>.jsonl, and the status line's `keepalive` fact is the
// warm-until time of the pause (epoch seconds), 0 outside one.
// Pauses live in this module: a reload starts a new environment and the engine cancels the old one's
// timers, so a reload drops the pause until the next turn end instead of doubling it. The `arm` mark
// lives in $.state, which outlives a reload.
import { atom, read } from 'claude-code'
import type { EngineInterface, On, TurnCompleteInput } from 'claude-code'

import type { DeckConfigValues, DeckKeepaliveLedger } from '../types'
import { cacheFile, parseCacheState, type DeckCacheState } from './cache-guard'
import { refreshCacheState } from './cache-state'
import { claudeDir, DEFAULT_CONFIG } from './config'
import { economyOn, fileId } from './economy'
import { appendLine, logError } from './health-log'
import { dialogOpen, holdDialog } from './keepalive-dialog'
import { afterColdReturn, afterTurn, mayPing, pingCost, readUnit } from './keepalive-ledger'
import { BALANCED_WINDOWS, fixRow, ROW_KEY, rowOfTtl } from './keepalive-row'
import { type CacheTtl, classifyPause, COMPACT_HEADER, compactFloor, inBlackout, LEAD_MS, nextPingAt, type PauseState, stopAction } from './keepalive-rules'
import { clearStop, stopDue, stopOf } from './keepalive-stop'
import { EFFORT_HEADER } from './pin'
import { SPEND_HEADER } from './spend-guard'
import { setFacts } from './statusline'

export const KEEPALIVE_PROMPT = 'Cache keepalive ping. You have no tools. Reply with the one word: ok'

const TTL_MS: Record<CacheTtl, number> = { '5m': 300_000, '1h': 3_600_000 }
// A cold return past an hour loses nothing: 1h would be cold there too.
const COLD_GAP_MS = 3_600_000

type Entry = {
  event: 'arm' | 'ping' | 'stop' | 'compact' | 'skip' | 'cancel'
  state?: PauseState
  profile?: string
  ttl?: CacheTtl
  windows?: Record<PauseState, number>
  usage?: unknown
  reason?: 'window' | 'blackout' | 'new-turn' | 'fork-failed' | 'compact-failed' | 'off' | 'below-floor' | 'no-cache' | 'ledger' | 'key' | 'clear' | 'resume' | 'expired' | 'compacted' | 'model-switch'
  tokens?: number
  style?: string
  // A stop key's end: the pings its window still had, the economy report's saving.
  saved?: number
}
type Plan = { ttl: CacheTtl; profile: string; windows: Record<PauseState, number>; state: PauseState; pauseStartMs: number; expiresAtMs: number; pingsSent: number }
// `ttl` once the pause knows its cache TTL: a row turned Off ends only its own TTL's pauses; `plan` once its timer is set;
// `held` once a running main turn held its tick (under a stop), which that turn's end runs.
type Pause = { ttl?: CacheTtl; timer?: { cancel: () => void }; plan?: Plan; held?: true }

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

/** The deck config's values, read at each step so a switch turned Off stops the next one. */
async function values($: EngineInterface): Promise<DeckConfigValues> {
  return (await read($, CONFIG)).values
}

/** The row a cache TTL runs, through fixRow: an unknown profile or a bad field never reaches the runtime. */
function rowFor(v: DeckConfigValues, ttl: CacheTtl) {
  const row = rowOfTtl(ttl)
  return fixRow(row, v[ROW_KEY[row]])
}

export function anyRowOn(v: DeckConfigValues): boolean {
  return rowFor(v, '5m').on || rowFor(v, '1h').on
}

// The sessions whose session.start was interactive; the one live pause of each session.
const interactive = new Set<string>()
const pauses = new Map<string, Pause>()
// Stop presses per session: a turn end whose reads ran across one opens no window.
const presses = new Map<string, number>()
// The sessions whose main turn runs, from its turn.start to its turn.complete.
const turning = new Set<string>()
// The id a /clear or a resume left, whose mark the next id takes: no session.start fires for that one.
let leftBy: string | undefined
// The log's appends, one after another in this process.
let logQueue: Promise<void> = Promise.resolve()

/** Appends one entry, timed `t` (ms), to session `id`'s log after the earlier ones; never rejects. */
function log($: EngineInterface, id: string, t: number, entry: Entry): Promise<void> {
  logQueue = logQueue
    .then(async () => {
      const line = `${JSON.stringify({ t: new Date(t).toISOString(), ...entry })}\n`
      await appendLine($, `${await claudeDir($)}/claude-deck/keepalive/${fileId(id)}.jsonl`, line)
    })
    .catch((err: unknown) => logError($, `deck: the keepalive log: ${err}`))
  return logQueue
}

/** The plan after every ping it still makes. */
function lastPing(plan: Plan): Plan {
  let p = plan
  for (let at = nextPingAt(p); at !== undefined; at = nextPingAt(p)) p = { ...p, expiresAtMs: at + TTL_MS[p.ttl], pingsSent: p.pingsSent + 1 }
  return p
}

/** The expiry after every ping the plan still makes: what the status line shows as warm-until. */
export function warmUntil(plan: Plan): number {
  return lastPing(plan).expiresAtMs
}

/** Session `id`'s window plan, none outside a pause or while its pause still reads. */
export function planOf(id: string): Plan | undefined {
  return pauses.get(id)?.plan
}

/** Whether session `id`'s main turn runs now: a stop action then waits for its end (turnEnd). */
export function turnRunning(id: string): boolean {
  return turning.has(id)
}

/** Whether session `id` is an interactive one: the first id after a /clear or a resume takes the mark of the one it left. */
function interactiveId(id: string): boolean {
  if (leftBy !== undefined && id !== leftBy) {
    interactive.add(id)
    leftBy = undefined
  }
  return interactive.has(id)
}

/** A stop press in session `id`: a turn end of that session still reading opens no window. */
export function pressed(id: string): void {
  presses.set(id, (presses.get(id) ?? 0) + 1)
}

function facts($: EngineInterface, keepalive: number): void {
  void setFacts($, { keepalive }).catch((err: unknown) => logError($, `deck: the keepalive fact: ${err}`))
}

/** Ends session `id`'s pause (only `mine` when given): its timer cancelled, the fact back to 0. */
function endPause($: EngineInterface, id: string, mine?: Pause): boolean {
  const held = pauses.get(id)
  if (held === undefined || (mine !== undefined && held !== mine)) return false
  held.timer?.cancel()
  pauses.delete(id)
  facts($, 0)
  return true
}

function minuteOfDay(ms: number): number {
  const d = new Date(ms)
  return d.getHours() * 60 + d.getMinutes()
}

/** Sets the timer for the plan's next ping, or for its stop point when the window has none left. */
function schedule($: EngineInterface, id: string, mine: Pause, plan: Plan, nowMs: number): void {
  if (pauses.get(id) !== mine) return
  const at = nextPingAt(plan)
  const fireAt = at ?? plan.expiresAtMs - LEAD_MS[plan.ttl]
  mine.plan = plan
  mine.timer = $.clock.after(Math.max(0, fireAt - nowMs), () => {
    void fire($, id, mine, plan, at !== undefined).catch((err: unknown) => {
      logError($, `deck: the keepalive: ${err}`)
      endPause($, id, mine)
    })
  })
  facts($, Math.floor(warmUntil(plan) / 1000))
}

/** A timer's turn: re-reads the switch, then pings (or stops at the blackout) or runs the stop point. */
async function fire($: EngineInterface, id: string, mine: Pause, plan: Plan, ping: boolean): Promise<void> {
  if (pauses.get(id) !== mine) return
  const [v, t] = await Promise.all([values($), $.clock.now()])
  if (pauses.get(id) !== mine) return
  if (!rowFor(v, plan.ttl).on) {
    endPause($, id, mine)
    await log($, id, t, { event: 'stop', reason: 'off' })
    return
  }
  // A stop that already ran: no ping of any window, a window a race opened after the press included (the hard rule).
  const stop = await stopOf($, id)
  if (stop?.mode === 'off') {
    endPause($, id, mine)
    await log($, id, t, { event: 'stop', reason: 'key' })
    return
  }
  // A main turn (a task's) runs under the stop: it warms the cache, so no ping and no stop action until its end.
  if (stop !== undefined && turning.has(id)) {
    mine.held = true
    return
  }
  // Past the expiry (a suspend, a stalled worker) no cache is left: a fork or a compaction would pay for the whole context.
  if (t >= plan.expiresAtMs) {
    endPause($, id, mine)
    await log($, id, t, { event: 'stop', reason: 'expired' })
    return
  }
  if (!ping) return stopPoint($, id, mine, plan, v, t, 'window')
  // A stop key's press: this tick may be its stop instead of a ping.
  await stopDue($)
  if (pauses.get(id) !== mine) return
  if (inBlackout(String(v['economy.keepaliveBlackout'] ?? ''), minuteOfDay(t))) {
    await log($, id, t, { event: 'stop', reason: 'blackout' })
    return stopPoint($, id, mine, plan, v, t, 'blackout')
  }
  // B pays each ping from the ledger: nothing covers one, the pause stops at once; after a paid ping
  // the stop point may compact (B+compact), before any ping it ends with no compaction.
  let cover: { ledger: number; tokens: number; read: number } | undefined
  if (plan.profile === 'B') {
    const [usage, saved, read] = await Promise.all([$.session.usage(), ledgerOf($, id), readOf($)])
    if (pauses.get(id) !== mine) return
    const tokens = usage.context.tokens ?? 0
    if (!mayPing(saved, tokens, read)) {
      await log($, id, t, { event: 'stop', reason: 'ledger' })
      if (plan.pingsSent >= 1) return stopPoint($, id, mine, plan, v, t, 'ledger')
      endPause($, id, mine)
      return
    }
    cover = { ledger: saved, tokens, read }
  }
  // A stop key or a prompt during the reads above: no ping (the hard rule); a stop action under way ends the pause.
  const [stopped, live] = await Promise.all([stopOf($, id), $.session.id()])
  if (pauses.get(id) !== mine) return
  // A /clear moved the process on: a fork now would ping the new conversation.
  if (live !== id) {
    endPause($, id, mine)
    return
  }
  if (stopped?.mode === 'off') return
  const r = await $.model.fork({ prompt: KEEPALIVE_PROMPT }).catch((err: unknown) => logError($, `deck: the keepalive ping: ${err}`))
  // The fork moves the cache's expiry but fires no session.measure.
  await refreshCacheState($)
  if (pauses.get(id) !== mine) return
  if (r === undefined || !r.isAnswered) {
    endPause($, id, mine)
    // Nothing to fork sent no request: a skip; any other failure ends the pause, never retried.
    await log($, id, t, { event: r?.reason === 'nothing-to-fork' ? 'skip' : 'stop', reason: 'fork-failed' })
    return
  }
  if (cover !== undefined) {
    // The ping re-cached the context: its expiry is the cold return's date, and its cost leaves the ledger.
    await putLedger($, id, { ledger: cover.ledger - pingCost(cover.tokens, cover.read), expiresAt: Math.round((t + TTL_MS[plan.ttl]) / 1000), ttl: plan.ttl, atMs: t })
  }
  await log($, id, t, { event: 'ping', state: plan.state, profile: plan.profile, ttl: plan.ttl, windows: plan.windows, usage: r.usage })
  schedule($, id, mine, { ...plan, expiresAtMs: t + TTL_MS[plan.ttl], pingsSent: plan.pingsSent + 1 }, await $.clock.now())
}

/** The window's end: compact (5m, switch On or n4's rule, at or over the floor) or let the cache expire; logged. */
async function stopPoint($: EngineInterface, id: string, mine: Pause, plan: Plan, v: DeckConfigValues, t: number, reason: 'window' | 'blackout' | 'ledger' | 'key'): Promise<void> {
  const [usage, floorEnv] = await Promise.all([$.session.usage(), $.env.get('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS')])
  if (pauses.get(id) !== mine) return
  const tokens = usage.context.tokens ?? 0
  const floor = compactFloor(floorEnv)
  // n4 ignores the switch: it compacts only after a ping, never in a mid-task pause (the replay's n4).
  // B follows the switch and needs a paid ping first: no compaction from a stop with 0 pings.
  const compactOn = plan.profile === 'n4' ? plan.pingsSent >= 1 && plan.state !== 'mid' : plan.profile === 'B' ? plan.pingsSent >= 1 && economyOn(v, 'keepaliveCompact') : economyOn(v, 'keepaliveCompact')
  if (stopAction({ ttl: plan.ttl, compactOn, contextTokens: tokens, floor }) === 'compact') {
    // Before it runs, so deck's own session.compact hook finds no pause to end.
    endPause($, id, mine)
    try {
      const done = await $.session.compact()
      await refreshCacheState($)
      // A hook's veto ran no compaction.
      if (!('skip' in done && done.skip)) await log($, id, t, { event: 'compact', tokens })
    } catch (err) {
      logError($, `deck: the keepalive compaction: ${err}`)
      await log($, id, t, { event: 'stop', reason: 'compact-failed' })
    }
    return
  }
  endPause($, id, mine)
  if (plan.ttl === '5m' && compactOn) await log($, id, t, { event: 'skip', reason: 'below-floor', tokens })
  else if (reason === 'window') await log($, id, t, { event: 'stop', reason: 'window' })
}

/** The stop key ends session `id`'s window now: its stop point with the stored plan; a pause still reading ends bare. */
export async function stopNow($: EngineInterface, id: string): Promise<void> {
  const mine = pauses.get(id)
  if (mine?.plan === undefined) {
    endPause($, id)
    return
  }
  const plan = mine.plan
  const [v, t] = await Promise.all([values($), $.clock.now()])
  if (pauses.get(id) !== mine) return
  await log($, id, t, { event: 'stop', reason: 'key', saved: lastPing(plan).pingsSent - plan.pingsSent })
  return stopPoint($, id, mine, plan, v, t, 'key')
}

/** Session `id`'s cache state file, parsed; none when absent or bad. */
async function cacheState($: EngineInterface, id: string) {
  const file = cacheFile(await claudeDir($), id)
  return parseCacheState((await $.fs.exists(file)) ? await $.fs.read(file) : undefined)
}

// The B ledger's $.state family, one member per session id (deck/types declares it).
const LEDGER = { plugin: 'deck', key: 'ledger' } as const

/** Writes session `id`'s B ledger state. */
async function putLedger($: EngineInterface, id: string, value: DeckKeepaliveLedger): Promise<void> {
  await $.state.set({ ...LEDGER, id }, value)
}

/** Session `id`'s B ledger from $.state, 0 when none is stored or the stored one is unreadable. */
async function ledgerOf($: EngineInterface, id: string): Promise<number> {
  const held = await $.state.get({ ...LEDGER, id })
  return typeof held.value?.ledger === 'number' ? held.value.ledger : 0
}

/** The cache-read unit of the session's model; the dearest one when the engine names no model. */
async function readOf($: EngineInterface): Promise<number> {
  return readUnit(await $.session.model().catch(() => undefined))
}

/** A 5m turn's end feeds the B ledger, pause or no pause: the turn's cache-write saving, then a cold return's lost one; its real expiry is kept with the time it was read. */
async function feedLedger($: EngineInterface, id: string, e: TurnCompleteInput, cache: DeckCacheState | undefined, nowMs: number): Promise<void> {
  if (cache?.ttl !== '5m' || cache.expiresAt === undefined) return
  const held = await $.state.get({ ...LEDGER, id })
  let ledger = typeof held.value?.ledger === 'number' ? held.value.ledger : 0
  // A turn that started after the last turn's expiry (gap ≤ an hour) paid a 5m rewrite 1h would have read warm.
  const startMs = nowMs - e.durationMs
  // The stored expiry is real only when it postdates the write that stored it; a state no request has refreshed since has none.
  const expiredAtMs = held.value?.expiresAt !== undefined && held.value.atMs !== undefined && held.value.expiresAt * 1000 >= held.value.atMs ? held.value.expiresAt * 1000 : undefined
  if (expiredAtMs !== undefined && startMs > expiredAtMs && startMs - expiredAtMs <= COLD_GAP_MS) ledger = afterColdReturn(ledger, cache.tokens ?? 0, await readOf($))
  // Only a counted turn carries usage: its cache write is the saving's size; an interrupt or API error carries none.
  const written = e.usage?.cache_creation_input_tokens
  if (written !== undefined) ledger = afterTurn(ledger, { cacheWrite: written })
  await putLedger($, id, { ledger, expiresAt: cache.expiresAt, ttl: '5m', atMs: nowMs })
}

/** A main turn's end: a new pause replaces the old, its state from the agents and the turn's answer. */
async function startPause($: EngineInterface, e: TurnCompleteInput): Promise<void> {
  const id = await $.session.id()
  const press = presses.get(id) ?? 0
  if (!interactiveId(id)) return
  // A stop keeps the window in force, its cutoff and timer, and opens none (the hard rule).
  if ((await stopOf($, id)) !== undefined) return
  // Every row Off: no state write and no log line.
  if (!anyRowOn(await values($))) return
  // A /clear while these reads ran found no pause to end: none opens under the old id.
  if ((await $.session.id()) !== id) return
  endPause($, id)
  const mine: Pause = {}
  pauses.set(id, mine)
  // Written after the pause is set, so a prompt that lands during the write still ends it.
  const [cache, agents, v, nowMs] = await Promise.all([refreshCacheState($).then(() => cacheState($, id)), $.agent.list().catch(() => []), values($), $.clock.now()])
  // With a row On, every 5m turn end feeds the ledger, pause or no pause, even one a prompt took over: the turn's write is the saving B spends.
  await feedLedger($, id, e, cache, nowMs)
  // A later turn end or a prompt took this pause over while the reads ran.
  if (pauses.get(id) !== mine) return
  const ttl = cache?.ttl
  // No state, or one already past its ping time: a ping now would write the whole context, not read it.
  if (cache?.expiresAt === undefined || (ttl !== '5m' && ttl !== '1h') || cache.expiresAt * 1000 - LEAD_MS[ttl] <= nowMs) {
    endPause($, id, mine)
    await log($, id, nowMs, { event: 'skip', reason: 'no-cache' })
    return
  }
  // The live TTL picks the row; its stored values are the windows, named and custom alike.
  const row = rowFor(v, ttl)
  if (!row.on) {
    endPause($, id, mine)
    return
  }
  mine.ttl = ttl
  // B always runs balanced's windows as its ledger's cap; the row's stored values show as dashes.
  const windows = row.profile === 'B' ? { ...BALANCED_WINDOWS.FiveMin } : { waiting: row.waiting, delivered: row.delivered, mid: row.mid }
  const backgroundRunning = agents.some(agent => agent.status === 'running' || agent.status === 'pending')
  const state = classifyPause({ backgroundRunning, dialogOpen: dialogOpen(id), lastText: e.answer })
  // B pays its pings from the ledger: nothing covers the first one, the pause stops at once, no warm fact.
  if (row.profile === 'B') {
    const [usage, saved, read] = await Promise.all([$.session.usage(), ledgerOf($, id), readOf($)])
    if (pauses.get(id) !== mine) return
    if (!mayPing(saved, usage.context.tokens ?? 0, read)) {
      endPause($, id, mine)
      await log($, id, nowMs, { event: 'stop', reason: 'ledger' })
      return
    }
  }
  // A press while this turn end read: its stop read came too early to see it.
  if ((presses.get(id) ?? 0) !== press) {
    endPause($, id, mine)
    return
  }
  schedule($, id, mine, { ttl, profile: row.profile, windows, state, pauseStartMs: nowMs, expiresAtMs: cache.expiresAt * 1000, pingsSent: 0 }, nowMs)
}

/**
 * A main turn's end under a stop: the stop action, now safe as the turn warmed the cache; a tick the turn held
 * runs from the plan's own times (each ping time already past counts as sent), so the window's planned end stays.
 */
async function turnEnd($: EngineInterface, id: string): Promise<void> {
  await stopDue($)
  const mine = pauses.get(id)
  if (mine?.plan === undefined || mine.held === undefined) return
  delete mine.held
  const t = await $.clock.now()
  let plan = mine.plan
  for (let at = nextPingAt(plan); at !== undefined && at <= t; at = nextPingAt(plan)) plan = { ...plan, expiresAtMs: at + TTL_MS[plan.ttl], pingsSent: plan.pingsSent + 1 }
  schedule($, id, mine, plan, t)
}

/**
 * A prompt or a turn start: the user is back, so the pause ends with no compaction. The operator's own prompt
 * (`composer`) clears a stop (E2); any other turn keeps a stopped session's window, its timer and cutoff.
 */
async function cancelPause($: EngineInterface, composer: boolean): Promise<void> {
  const id = await $.session.id()
  if (composer) await clearStop($, id)
  else if ((await stopOf($, id)) !== undefined) return
  await dropPause($, id, 'new-turn')
}

/** Ends session `id`'s pause; logged only when its timer was set (a pause still reading never ran). */
async function dropPause($: EngineInterface, id: string, reason: 'new-turn' | 'compacted' | 'model-switch'): Promise<void> {
  const ran = pauses.get(id)?.timer !== undefined
  if (endPause($, id) && ran) await log($, id, await $.clock.now(), { event: 'stop', reason })
}

/**
 * Writes session `id`'s `arm` line once across reloads: the first to set its $.state mark writes it.
 * shortcut: the mark borrows the `open` family (a member id no fold uses), declare its own key when
 * deck/types may change.
 */
async function arm($: EngineInterface, id: string): Promise<void> {
  const ref = { plugin: 'deck', key: 'open', id: `keepalive-arm:${id}` } as const
  const held = await $.state.get(ref)
  if (held.value === true) return
  if (!(await $.state.set(ref, true, { ifVersion: held.version })).isSet) return
  const style = await $.settings.read({ key: 'outputStyle' }).catch(() => undefined)
  await log($, id, await $.clock.now(), { event: 'arm', style: typeof style === 'string' ? style : '' })
}

/** A row Off in `v`: every pause under that row's TTL ends now, its fact back to 0. */
async function switchOff($: EngineInterface, v: DeckConfigValues): Promise<void> {
  const t = await $.clock.now()
  for (const [id, held] of [...pauses]) if (held.ttl !== undefined && !rowFor(v, held.ttl).on && endPause($, id, held)) await log($, id, t, { event: 'stop', reason: 'off' })
}

/**
 * Registers the keepalive's hooks, the dialog cancel's among them. register.tsx holds its own
 * unmatched session.start, session.end, turn.complete and prompt.submit, and an event takes one unmatched
 * hook per module, so these four carry a matcher.
 */
export function registerKeepalive(on: On): void {
  on('session.start', { isInteractive: true }, async ($, e, next) => {
    void (async () => {
      const id = await $.session.id()
      interactive.add(id)
      if (anyRowOn(await values($))) await arm($, id)
    })().catch((err: unknown) => logError($, `deck: the keepalive arm: ${err}`))
    return next(e)
  })
  // A /clear or a resume goes on under a new id: the old id's pause ends (its timer would fork the new conversation).
  on('session.end', { reason: ['clear', 'resume'] }, async ($, e, next) => {
    const id = e.sessionId
    if (interactiveId(id)) {
      interactive.delete(id)
      turning.delete(id)
      leftBy = id
      if (endPause($, id)) {
        void (async () => log($, id, await $.clock.now(), { event: 'stop', reason: e.reason }))().catch((err: unknown) => logError($, `deck: the keepalive end: ${err}`))
      }
    }
    return next(e)
  })
  // Every config write (the config poll's loadConfig, a panel save): a row turned Off acts at once.
  on('state.set', { plugin: 'deck', key: 'config' }, async ($, e, next) => {
    const done = await next(e)
    await switchOff($, e.value.values).catch((err: unknown) => logError($, `deck: the keepalive off: ${err}`))
    return done
  })
  // An API-error or refused turn leaves no answer to wait on: no pause, yet it ends the turn. An agent's end may be a stop's last source.
  on('turn.complete', { reason: ['answer', 'aborted', 'refusal', 'error'] }, async ($, e, next) => {
    if (e.agentId === undefined) {
      void (async () => {
        const id = await $.session.id()
        turning.delete(id)
        if ((await stopOf($, id)) !== undefined) await turnEnd($, id)
        else if (e.reason === 'answer' || e.reason === 'aborted') await startPause($, e)
      })().catch((err: unknown) => logError($, `deck: the keepalive pause: ${err}`))
    } else void stopDue($, e.agentId).catch((err: unknown) => logError($, `deck: the keepalive stop: ${err}`))
    return next(e)
  })
  // The user's own prompt; a notification's or a peer's turn ends the pause at its turn.start.
  on('prompt.submit', { origin: { kind: 'composer' } }, async ($, e, next) => {
    await cancelPause($, true).catch((err: unknown) => logError($, `deck: the keepalive cancel: ${err}`))
    return next(e)
  })
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      await (async () => {
        turning.add(await $.session.id())
        await cancelPause($, false)
      })().catch((err: unknown) => logError($, `deck: the keepalive cancel: ${err}`))
    }
    return next(e)
  })
  // A compaction (none on a veto) and a model change leave no cache a fork could read: it would pay for the whole context.
  on('session.compact', { trigger: ['manual', 'auto', 'plugin'] }, async ($, e, next) => {
    const done = await next(e)
    if (e.agentId === undefined && !('skip' in done && done.skip)) await $.session.id().then(id => dropPause($, id, 'compacted')).catch((err: unknown) => logError($, `deck: the keepalive after a compaction: ${err}`))
    return done
  })
  // pin.ts holds the unmatched hook of this event, so this one names every source.
  on('classic.PostModelSwitch', { source: ['command', 'picker', 'sdk', 'auto', 'resume'] }, async ($, e, next) => {
    if (e.from_model !== e.to_model) await $.session.id().then(id => dropPause($, id, 'model-switch')).catch((err: unknown) => logError($, `deck: the keepalive after a model switch: ${err}`))
    return next(e)
  })
  // A main dialog still open at 4 min moves to the chat (keepalive-dialog.ts); no other AskUserQuestion hook.
  // Only under the FiveMin row: a longer cache outlives the dialog. deck's effort question (pin.ts) runs in
  // no turn, so its refusal would tell no model anything: it stays open. The spend guard's question
  // (spend-guard.ts) and a plugin's compact dialog (contextmon) close at their own time, before the cache expires.
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    const header = e.questions[0]?.header
    if (e.agentId !== undefined || header === EFFORT_HEADER || header === SPEND_HEADER || header === COMPACT_HEADER) return next(e)
    const id = await $.session.id()
    const live = interactiveId(id) && rowFor(await values($), '5m').on && !['30m', '1h'].includes((await cacheState($, id))?.ttl ?? '')
    return holdDialog($, id, live, () => next(e), t => log($, id, t, { event: 'cancel' }))
  })
}
