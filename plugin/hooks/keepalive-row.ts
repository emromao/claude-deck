/**
 * Pure keepalive row values: the 2 settings rows' keys, profiles and value rules, 1 row per
 * cache TTL. No `$`, no I/O — config, panel and runtime import them.
 */
import type { PauseState } from './keepalive-rules'

export type RowTtl = 'FiveMin' | 'OneHour'
export type KeepaliveRow = { on: boolean; profile: string; waiting: number; delivered: number; mid: number }

/** The settings key of each row. */
export const ROW_KEY: Record<RowTtl, string> = {
  FiveMin: 'economy.keepaliveFiveMin',
  OneHour: 'economy.keepaliveOneHour',
}

/** The dropdown's profiles, `custom` last; B is runtime-only (Task: the ledger). */
export const ROW_PROFILES: Record<RowTtl, readonly string[]> = {
  FiveMin: ['short', 'balanced', 'aggressive', 'max', 'n4', 'B', 'custom'],
  OneHour: ['short', 'balanced', 'aggressive', 'max', 'custom'],
}

/** balanced's windows, every row's default and B's cap; kept out of the string-keyed PROFILE_VALUES so the type proves them present. */
export const BALANCED_WINDOWS: Record<RowTtl, Record<PauseState, number>> = {
  FiveMin: { waiting: 60, delivered: 25, mid: 45 },
  OneHour: { waiting: 1, delivered: 0, mid: 1 },
}

/** A named profile's windows (waiting / delivered / mid): 5m minutes, 1h pings. B and custom have no entry: the stored values are the truth. */
export const PROFILE_VALUES: Record<RowTtl, Record<string, Record<PauseState, number>>> = {
  FiveMin: {
    short: { waiting: 45, delivered: 20, mid: 30 },
    balanced: BALANCED_WINDOWS.FiveMin,
    aggressive: { waiting: 60, delivered: 25, mid: 60 },
    max: { waiting: 60, delivered: 60, mid: 60 },
    n4: { waiting: 60, delivered: 25, mid: 0 },
  },
  OneHour: {
    short: { waiting: 1, delivered: 0, mid: 0 },
    balanced: BALANCED_WINDOWS.OneHour,
    aggressive: { waiting: 2, delivered: 0, mid: 1 },
    max: { waiting: 2, delivered: 1, mid: 2 },
  },
}

/** A window field's range: integer minutes 0-60 on 5m, integer pings 0-3 on 1h. */
const RANGE_MAX: Record<RowTtl, number> = { FiveMin: 60, OneHour: 3 }

/** The row's default: Off, balanced, balanced's windows. */
export function rowDefault(ttl: RowTtl): KeepaliveRow {
  return { on: false, profile: 'balanced', ...BALANCED_WINDOWS[ttl] }
}

/** The row a stored value holds: a bad field alone falls back (its profile's window, else balanced's), an unknown profile goes. */
export function fixRow(ttl: RowTtl, value: unknown): KeepaliveRow {
  const base = rowDefault(ttl)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return base
  const stored = value as Record<string, unknown>
  const profile = typeof stored.profile === 'string' && ROW_PROFILES[ttl].includes(stored.profile) ? stored.profile : base.profile
  const window = (state: PauseState): number => {
    const v = stored[state]
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= RANGE_MAX[ttl] ? v : PROFILE_VALUES[ttl][profile]?.[state] ?? base[state]
  }
  return { on: typeof stored.on === 'boolean' ? stored.on : base.on, profile, waiting: window('waiting'), delivered: window('delivered'), mid: window('mid') }
}

/** The row after a profile pick: a named profile writes its windows, B or custom keeps the stored ones. */
export function pickProfile(ttl: RowTtl, row: KeepaliveRow, profile: string): KeepaliveRow {
  const windows = PROFILE_VALUES[ttl][profile]
  return { on: row.on, profile, waiting: windows?.waiting ?? row.waiting, delivered: windows?.delivered ?? row.delivered, mid: windows?.mid ?? row.mid }
}

/** The row after one edited window: rounded, clamped to the row's range, and the profile goes custom. */
export function editValue(ttl: RowTtl, row: KeepaliveRow, state: PauseState, n: number): KeepaliveRow {
  const v = Math.round(n)
  return { ...row, profile: 'custom', [state]: Number.isFinite(v) ? Math.min(RANGE_MAX[ttl], Math.max(0, v)) : 0 }
}

/** The row a session's live cache TTL runs. */
export function rowOfTtl(ttl: '5m' | '1h'): RowTtl {
  return ttl === '1h' ? 'OneHour' : 'FiveMin'
}
