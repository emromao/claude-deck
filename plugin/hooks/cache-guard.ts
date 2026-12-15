// Shared cache facts and the cache-off prompt block.
import type { EngineInterface, PromptSubmitInput } from 'claude-code'

import type { DeckConfigValues } from '../types'
import { claudeDir } from './config'
import { fileId, logAction } from './economy'

/** The status line's cache state: `time` and `expiresAt` in seconds since the epoch, `tokens` the context of that input. */
export type DeckCacheState = { time: number; warm: boolean; expiresAt?: number; ttl?: string; tokens?: number }

// The env names that turn prompt caching off: the base switch and one per model family, as the
// 2.1.318 binary reads them.
const CACHE_OFF_BASE = 'DISABLE_PROMPT_CACHING'
const CACHE_OFF_FAMILIES: readonly string[] = ['OPUS', 'SONNET', 'HAIKU', 'FABLE', 'MYTHOS']

// When the session's last main-loop turn started (ms), noted at its turn.complete.
let turnStart: number | undefined

/** The session's cache state file under Claude's config dir (claudeDir), as the status line names it. */
export function cacheFile(claude: string, session: string): string {
  return `${claude}/claude-deck/cache/${fileId(session)}.json`
}

/** The state file's text as a state; none for no text, bad JSON, a non-object, or no boolean warm or numeric time. */
export function parseCacheState(text: string | undefined): DeckCacheState | undefined {
  if (text === undefined) return undefined
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const { time, warm, expires_at: expiresAt, ttl, tokens } = raw as Record<string, unknown>
  if (typeof warm !== 'boolean' || typeof time !== 'number') return undefined
  return {
    time,
    warm,
    ...(typeof expiresAt === 'number' ? { expiresAt } : {}),
    ...(typeof ttl === 'string' ? { ttl } : {}),
    ...(typeof tokens === 'number' ? { tokens } : {}),
  }
}

/**
 * The TTL and tokens to ask about, or none: no state; a state older than the start of the last
 * main-loop turn (the status line did not run for its response); a warm cache not yet expired; a
 * context under `minTokens`. A resumed session has no turn here, so its first state counts.
 */
export function coldFacts(
  state: DeckCacheState | undefined,
  nowSec: number,
  turnStartMs: number | undefined,
  contextTokens: number | undefined,
  minTokens: number,
): { ttl: string; tokens: number } | undefined {
  if (state === undefined) return undefined
  if (turnStartMs !== undefined && state.time < Math.floor(turnStartMs / 1000)) return undefined
  if (state.warm && (state.expiresAt === undefined || state.expiresAt > nowSec)) return undefined
  const tokens = contextTokens ?? state.tokens ?? 0
  return tokens < minTokens ? undefined : { ttl: state.ttl ?? '?', tokens }
}

/** Whether the prompt is the user's own Enter while idle: no command, no meta prompt, none into a turn. */
export function askable(e: Pick<PromptSubmitInput, 'command' | 'isMeta' | 'turnId' | 'origin'>): boolean {
  return e.origin.kind === 'composer' && e.command === undefined && !e.isMeta && e.turnId === undefined
}

/** Notes the start of the main-loop turn that just ended, `durationMs` long. */
export function noteTurnStart(durationMs: number): void {
  turnStart = Date.now() - durationMs
}

/** The env values that mean on: `1`, `true`, `yes`, `on`, case-insensitive, trimmed. */
function envTruthy(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes((value ?? '').trim().toLowerCase())
}

/**
 * The disabling env name that blocks a prompt sent now, or none: the base name truthy blocks always;
 * a family name blocks when the model id carries that family, and with no readable model any truthy
 * family name blocks. The names came from the 2.1.318 binary (incident 2026-11-03: one
 * `DISABLE_PROMPT_CACHING=1` in settings.json env reached every open session).
 */
export function cacheOffName(env: Record<string, string | undefined>, model: string | undefined): string | undefined {
  if (envTruthy(env[CACHE_OFF_BASE])) return CACHE_OFF_BASE
  for (const family of CACHE_OFF_FAMILIES) {
    const name = `${CACHE_OFF_BASE}_${family}`
    if (!envTruthy(env[name])) continue
    // An empty id counts as unread: any truthy family name then blocks.
    if (!model || model.toLowerCase().includes(family.toLowerCase())) return name
  }
  return undefined
}

/**
 * For `prompt.submit`: when "Cache-off block" is On and a disabling env name is set for this
 * session, drops the prompt. A slash command passes. Claude Code puts the user's own idle Enter back in the box;
 * any other drop carries the text.
 */
export async function cacheOffGuard($: EngineInterface, e: PromptSubmitInput, values: DeckConfigValues): Promise<{ drop: string } | undefined> {
  if (values['hooks.cacheOffBlock'] !== true || e.command !== undefined) return undefined
  // Literal names: the loader lists a module's env reads from them.
  const [base, opus, sonnet, haiku, fable, mythos, model] = await Promise.all([
    $.env.get('DISABLE_PROMPT_CACHING').catch(() => undefined),
    $.env.get('DISABLE_PROMPT_CACHING_OPUS').catch(() => undefined),
    $.env.get('DISABLE_PROMPT_CACHING_SONNET').catch(() => undefined),
    $.env.get('DISABLE_PROMPT_CACHING_HAIKU').catch(() => undefined),
    $.env.get('DISABLE_PROMPT_CACHING_FABLE').catch(() => undefined),
    $.env.get('DISABLE_PROMPT_CACHING_MYTHOS').catch(() => undefined),
    $.session.model().catch(() => undefined),
  ])
  const env: Record<string, string | undefined> = { DISABLE_PROMPT_CACHING: base, DISABLE_PROMPT_CACHING_OPUS: opus, DISABLE_PROMPT_CACHING_SONNET: sonnet, DISABLE_PROMPT_CACHING_HAIKU: haiku, DISABLE_PROMPT_CACHING_FABLE: fable, DISABLE_PROMPT_CACHING_MYTHOS: mythos }
  const hit = cacheOffName(env, model)
  if (hit === undefined) return undefined
  const value = env[hit] ?? ''
  // The block's tokens and TTL price it for the economy report: the context this send would have
  // cached and the TTL its writes would have used. Best effort: a failed read logs 0 and `?`.
  const { state, tokens } = await ownCacheFacts($).catch(() => ({ state: undefined, tokens: undefined }))
  await logAction($, { agent: 'main', feature: 'cacheOffBlock', tool: '', before_chars: 0, after_chars: 0, tokens: tokens ?? state?.tokens ?? 0, ttl: state?.ttl ?? '?', choice: 'block' })
  const why = `Not sent: prompt caching is off (${hit}=${value}). Remove it from settings.json env and restart the session, or turn "Cache-off block" Off in the deck hooks tab.`
  // Claude Code puts a dropped idle prompt back in the box itself: a fill here doubled the text.
  return { drop: askable(e) ? why : `${why}\nThe text was not put back; here it is:\n${e.text}` }
}

/** This session's cache state (its state file) and its live context tokens (its usage). */
export async function ownCacheFacts($: EngineInterface): Promise<{ state: DeckCacheState | undefined; tokens: number | undefined }> {
  const [claude, id] = await Promise.all([claudeDir($), $.session.id()])
  const file = cacheFile(claude, id)
  const [text, usage] = await Promise.all([$.fs.exists(file).then(found => (found ? $.fs.read(file) : undefined)), $.session.usage()])
  return { state: parseCacheState(text), tokens: usage.context.tokens }
}

/** This session's coldFacts: its own state file, the last turn's start and the live context tokens. */
export async function ownColdFacts($: EngineInterface, values: DeckConfigValues): Promise<{ ttl: string; tokens: number } | undefined> {
  const { state, tokens } = await ownCacheFacts($)
  return coldFacts(state, Date.now() / 1000, turnStart, tokens, Number(values['economy.coldGuardMinTokens']))
}
