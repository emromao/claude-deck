// Claude Code can skip idle compaction near a usage limit without a local log.
// On the 1h cache, deck can compact an idle main interactive session three minutes
// before expiry if the engine has not already compacted. Each step is logged locally.
import { atom, read } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import { cacheFile, parseCacheState } from './cache-guard'
import { refreshCacheState } from './cache-state'
import { claudeDir, DEFAULT_CONFIG } from './config'
import { economyOn, fileId } from './economy'
import { appendLine, logError } from './health-log'

export const FIRE_LEAD_MS = 180_000
export const MIN_LEFT_MS = 60_000

export function engineIdleFloor(env: string | undefined): number {
  return env !== undefined && /^[1-9]\d*$/.test(env) ? Math.max(100_000, Number(env)) : 200_000
}

export function fireAt(expiresAtMs: number): number {
  return expiresAtMs - FIRE_LEAD_MS
}

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)
const ROW = 'idleCompactFallback'
const interactive = new Set<string>()
let leftBy: string | undefined
// A prompt, compaction or session move can invalidate an arm while its reads are pending.
let revision = 0

type Timer = { cancel: () => void; expiresAtMs: number }
type Entry = { event: 'arm' | 'compact' | 'skip' | 'cancel'; reason?: string; tokens?: number }
const timers = new Map<string, Timer>()
let logQueue = Promise.resolve()

function log($: EngineInterface, id: string, entry: Entry): Promise<void> {
  logQueue = logQueue.then(async () => {
    const t = new Date(await $.clock.now()).toISOString()
    await appendLine($, (await claudeDir($)) + '/claude-deck/idle-compact/' + fileId(id) + '.jsonl', JSON.stringify({ t, ...entry }) + '\n')
  }).catch((err: unknown) => logError($, 'deck: the idle compact log: ' + err))
  return logQueue
}

function interactiveId(id: string): boolean {
  if (leftBy !== undefined && id !== leftBy) {
    interactive.add(id)
    leftBy = undefined
  }
  return interactive.has(id)
}

async function rowOn($: EngineInterface): Promise<boolean> {
  return economyOn((await read($, CONFIG)).values, ROW)
}

async function expiry($: EngineInterface, id: string): Promise<number | undefined> {
  const file = cacheFile(await claudeDir($), id)
  const cache = parseCacheState((await $.fs.exists(file)) ? await $.fs.read(file) : undefined)
  return cache?.ttl === '1h' && cache.expiresAt !== undefined && Number.isFinite(cache.expiresAt) ? cache.expiresAt * 1000 : undefined
}

function cancel($: EngineInterface, id: string, reason?: string): void {
  const timer = timers.get(id)
  if (timer === undefined) return
  timers.delete(id)
  timer.cancel()
  if (reason !== undefined) void log($, id, { event: 'cancel', reason })
}

async function cancelCurrent($: EngineInterface, reason: string): Promise<void> {
  revision += 1
  cancel($, await $.session.id(), reason)
}

async function fire($: EngineInterface, id: string, timer: Timer): Promise<void> {
  // A cancel bumps revision before its own await: a changed revision stops this fire too.
  const rev = revision
  const live = () => timers.get(id) === timer && revision === rev
  if (!live()) return
  const skip = (reason: string) => live() ? log($, id, { event: 'skip', reason }) : undefined
  try {
    if (!(await rowOn($))) return await skip('off')
    if ((await $.session.id()) !== id) return await skip('clear')
    const expiresAt = await expiry($, id)
    if (expiresAt !== undefined && expiresAt > timer.expiresAtMs) return await skip('newer-request')
    if (expiresAt === undefined || expiresAt - await $.clock.now() < MIN_LEFT_MS) return await skip('lapsed')
    if ((await $.agent.list()).some(agent => agent.status === 'running' || agent.status === 'pending')) return await skip('agents')
    const floor = engineIdleFloor(await $.env.get('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS'))
    const tokens = (await $.session.usage()).context.tokens ?? 0
    if (tokens < floor) return await skip('below-floor')
    if (!live()) return
    // The plugin compaction dispatches the same hook; this timer has already fired.
    timers.delete(id)
    let done
    try {
      done = await $.session.compact()
    } catch (err) {
      if (String(err) === 'HooksError: deck: $.session.compact: a turn is in flight; the conversation compacts between turns') {
        return await log($, id, { event: 'skip', reason: 'turn-in-flight' })
      }
      logError($, 'deck: the idle compact: ' + err)
      return await log($, id, { event: 'skip', reason: 'compact-failed' })
    }
    await refreshCacheState($)
    if ('skip' in done && done.skip) return await log($, id, { event: 'skip', reason: 'veto' })
    await log($, id, { event: 'compact', tokens })
    $.ui.toast('deck: compacted while idle, because Claude Code skipped its idle compaction.', { timeoutMs: 15000 })
  } finally {
    if (timers.get(id) === timer) timers.delete(id)
  }
}

async function arm($: EngineInterface, mine: number): Promise<void> {
  const id = await $.session.id()
  if (revision !== mine) return
  cancel($, id)
  if (!interactiveId(id) || !(await rowOn($))) return
  if ((await $.settings.read({ key: 'idleCompaction' }).catch(() => undefined)) === false ||
      (await $.settings.read({ key: 'autoCompactEnabled' }).catch(() => undefined)) === false ||
      await $.env.get('DISABLE_AUTO_COMPACT')) return
  await refreshCacheState($)
  const expiresAtMs = await expiry($, id)
  if (expiresAtMs === undefined || fireAt(expiresAtMs) <= await $.clock.now()) return
  const floor = engineIdleFloor(await $.env.get('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS'))
  const tokens = (await $.session.usage()).context.tokens ?? 0
  if (tokens < floor) return
  const delay = fireAt(expiresAtMs) - await $.clock.now()
  if (delay <= 0 || revision !== mine) return
  const timer: Timer = { expiresAtMs, ...$.clock.after(delay, () => {
    void fire($, id, timer).catch((err: unknown) => logError($, 'deck: the idle compact: ' + err))
  }) }
  timers.set(id, timer)
  await log($, id, { event: 'arm', tokens })
}

export function registerIdleCompact(on: On): void {
  // Never blocks or throws: a failed id read must not skip deck's other session.start work.
  on('session.start', { isInteractive: true }, async ($, e, next) => {
    void (async () => interactive.add(await $.session.id()))().catch((err: unknown) => logError($, 'deck: the idle compact start: ' + err))
    return next(e)
  })
  on('session.end', { reason: ['clear', 'resume'] }, async ($, e, next) => {
    revision += 1
    if (interactiveId(e.sessionId)) {
      interactive.delete(e.sessionId)
      leftBy = e.sessionId
    }
    cancel($, e.sessionId, e.reason)
    return next(e)
  })
  on('turn.complete', { reason: ['answer', 'aborted'] }, async ($, e, next) => {
    if (e.agentId === undefined) void arm($, ++revision).catch((err: unknown) => logError($, 'deck: the idle compact arm: ' + err))
    return next(e)
  })
  on('turn.start', {}, async ($, e, next) => {
    if (e.agentId === undefined) await cancelCurrent($, 'new-turn').catch((err: unknown) => logError($, 'deck: the idle compact cancel: ' + err))
    return next(e)
  })
  on('prompt.submit', { origin: { kind: 'composer' } }, async ($, e, next) => {
    await cancelCurrent($, 'new-turn').catch((err: unknown) => logError($, 'deck: the idle compact cancel: ' + err))
    return next(e)
  })
  on('session.compact', { trigger: ['manual', 'auto', 'plugin', 'precompute'] }, async ($, e, next) => {
    if (e.agentId === undefined) await cancelCurrent($, 'compacted').catch((err: unknown) => logError($, 'deck: the idle compact cancel: ' + err))
    return next(e)
  })
  on('state.set', { plugin: 'deck', key: 'config' }, async ($, e, next) => {
    const done = await next(e)
    if (!economyOn(e.value.values, ROW)) {
      revision += 1
      for (const id of timers.keys()) cancel($, id, 'off')
    }
    return done
  })
}
