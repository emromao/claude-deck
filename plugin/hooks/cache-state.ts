// The session's prompt cache state file, <claude dir>/claude-deck/cache/<session>.json, written from the
// engine's own usage figures: the cold guards, the keepalive and the idle compaction read it (cache-guard.ts).
import type { EngineInterface, On, SessionMeasureInput } from 'claude-code'

import { cacheFile } from './cache-guard'
import { claudeDir } from './config'
import { logError } from './health-log'
import { ensureDir, writeWhole } from './run'

const TTL_S = { '5m': 300, '1h': 3600 } as const
// A GPT model's cache lives 30 minutes, whatever TTL the request asked for.
const GPT = /^(?:[\w.-]+\/)?gpt-/
const GPT_TTL_S = 1800

/** The state file's text at `nowMs`, a GPT model's TTL corrected; none before the session's first response. */
export function cacheStateText(usage: Pick<SessionMeasureInput, 'context' | 'promptCache'>, nowMs: number, model: string | undefined): string | undefined {
  const cache = usage.promptCache
  if (cache === undefined) return undefined
  const time = Math.floor(nowMs / 1000)
  let warm = cache.isWarm
  let ttl: string = cache.ttl
  let expiresAt = cache.expiresAt === undefined ? undefined : Math.floor(cache.expiresAt / 1000)
  if (expiresAt !== undefined && GPT.test(model ?? '')) {
    expiresAt += GPT_TTL_S - TTL_S[cache.ttl]
    ttl = '30m'
    warm = warm && expiresAt > time
  }
  // JSON.stringify leaves an undefined key out.
  return JSON.stringify({ time, warm, expires_at: expiresAt, tokens: usage.context.tokens, ttl })
}

/** Writes this session's cache state; with no cache figure yet an existing file stays, for a resumed session's cold guard. */
export async function writeCacheState($: EngineInterface): Promise<void> {
  const [usage, id, claude, now, model] = await Promise.all([$.session.usage(), $.session.id(), claudeDir($), $.clock.now(), $.session.model().catch(() => undefined)])
  const text = cacheStateText(usage, now, model)
  if (text === undefined) return
  const file = cacheFile(claude, id)
  await ensureDir($, file.slice(0, file.lastIndexOf('/')))
  await writeWhole($, file, text)
}

/** writeCacheState for a hook: a failure is logged, never thrown. */
export async function refreshCacheState($: EngineInterface): Promise<void> {
  await writeCacheState($).catch((err: unknown) => logError($, `deck: the cache state: ${err}`))
}

export function registerCacheState(on: On): void {
  on('session.measure', { changed: 'promptCache' }, async ($, e, next) => {
    await refreshCacheState($)
    return next(e)
  })
}
