/**
 * Pure keepalive rules: pause states, ping windows, blackout, stop action.
 * No `$`, no I/O — the runtime module (`keepalive.ts`) applies them.
 */
export type PauseState = 'mid' | 'waiting' | 'delivered'
export type CacheTtl = '5m' | '1h'

const FOR_YOU = '── FOR YOU ──'
// The header of the compact dialog a plugin opens (contextmon): the keepalive leaves that dialog alone.
export const COMPACT_HEADER = 'Compact'

export function classifyPause(i: { backgroundRunning: boolean; dialogOpen: boolean; lastText: string }): PauseState {
  if (i.backgroundRunning) return 'mid'
  if (i.dialogOpen) return 'waiting'
  const lines = i.lastText.split('\n').map(l => l.trim()).filter(l => l !== '')
  if (lines.some((l, k) => l === FOR_YOU && k + 1 < lines.length)) return 'waiting'
  if (lines.at(-1)?.endsWith('?')) return 'waiting'
  return 'delivered'
}

/** How long before the expiry a ping (or the stop point) fires, per TTL. */
export const LEAD_MS: Readonly<Record<CacheTtl, number>> = { '5m': 30_000, '1h': 60_000 }

/** The next ping time, or none; `windows` are the row's values: 5m minutes, 1h pings per state. */
export function nextPingAt(p: { ttl: CacheTtl; windows: Record<PauseState, number>; state: PauseState; pauseStartMs: number; expiresAtMs: number; pingsSent: number }): number | undefined {
  const at = p.expiresAtMs - LEAD_MS[p.ttl]
  if (p.ttl === '5m') return at < p.pauseStartMs + p.windows[p.state] * 60_000 ? at : undefined
  return p.pingsSent >= p.windows[p.state] ? undefined : at
}

export function inBlackout(spec: string, minuteOfDay: number): boolean {
  const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(spec.trim())
  if (!m) return false
  const [sh, sm, eh, em] = m.slice(1).map(Number)
  if (sh === undefined || sm === undefined || eh === undefined || em === undefined) return false
  if (sh > 23 || eh > 23 || sm > 59 || em > 59) return false
  const start = sh * 60 + sm
  const end = eh * 60 + em
  return start > end ? minuteOfDay >= start || minuteOfDay < end : start < end && minuteOfDay >= start && minuteOfDay < end
}

export function stopAction(p: { ttl: CacheTtl; compactOn: boolean; contextTokens: number; floor: number }): 'compact' | 'expire' {
  return p.ttl === '5m' && p.compactOn && p.contextTokens >= p.floor ? 'compact' : 'expire'
}

export function compactFloor(env: string | undefined): number {
  return env !== undefined && /^[1-9]\d*$/.test(env) ? Number(env) : 100_000
}
