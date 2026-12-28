// The value of each Claude row deck owns, as <claude dir>/claude-deck/claude-stored.json holds it,
// one record per row key: { value, by: <pid>, at: <ms> }. A press stores its value before it writes
// (setClaude); the 2 s watch (applied.ts) compares every owned row's live value with its record and
// adopts a difference as changed outside the deck: it stores it, and the next tick toasts it, only
// in the process whose record is still the latest, so several deck processes toast one change once.
// A sibling of config.json, so the config file's checks and its reload stay as they are. The held
// rows keep one record more, `held`, never adopted (storeHeld).
import type { EngineInterface } from 'claude-code'

import type { DeckSetting } from '../types'
import { claudeCurrent } from './claude'
import { claudeDir, isObject } from './config'
import { logError } from './health-log'
import { DECK_LIST } from './list'
import { ownStat, withFileLock, writeWhole } from './run'
import { inSettingsQueue, parseObject, readSettings, settingsPath } from './settings-file'

/** One row's stored value: what it holds (absent: unset), the pid that stored it, when (epoch ms). */
export type StoredRecord = { value?: unknown; by: number; at: number }
export type StoredMap = Record<string, StoredRecord>
/** A process's own memory of the adopt step: the rows it adopted last tick (by the record's `at`), and every row and value it toasted. */
export type AdoptMemo = { pending: Map<string, { at: number; old: unknown }>; toasted: Set<string> }

// Two of the watch's 2 s ticks (applied.ts TICK_MS): another process's record this young may be a
// press whose settings write has not landed yet, so a difference waits.
// shortcut: a /config row relies on Claude Code 2.1.318 seeing another process's ~/.claude.json write
// within DEFER_MS (1 s poll); with CLAUDE_CODE_CONFIG_WATCH_EVENTS on Linux a missed event waits for its
// 60 s safety poll (once per process: it then polls), so that press is adopted back and costs one wrong
// toast per process and value, no setting written; re-check DEFER_MS if that variable is ever set here.
const DEFER_MS = 4000
const TOAST_MS = 8000
// More changes than this found in one tick (the first tick after a long gap) toast as one line.
const TOASTS_MAX = 2
// /config rows whose value is this session's state, not a setting (Claude Code 2.1.318: the session's
// model, its thinking toggle, `verbose` and `recap` from its own state): never adopted.
const SESSION_ROWS: readonly string[] = ['model', 'thinking', 'verbose', 'recap']

/** Whether deck stores and adopts a row: every claude row that applies to Claude, except the deny rules, the permission mode, the session-state /config rows and the held rows (their value is deck's own). */
export function ownedRow(entry: DeckSetting): boolean {
  if (entry.section !== 'claude' || entry.applies === undefined || entry.applies === 'deny' || entry.applies === 'permissionMode' || entry.hold !== undefined) return false
  return entry.applies !== 'config' || !SESSION_ROWS.includes(entry.target ?? '')
}

const OWNED = DECK_LIST.filter(ownedRow)

/** A value as a toast shows it: unset as `not set`, a string as it is, anything else as JSON. */
function shown(value: unknown): string {
  return value === undefined ? 'not set' : typeof value === 'string' ? value : JSON.stringify(value)
}

/**
 * One adopt tick, pure: per owned row in `live`, a row with no record is seeded (no toast), a value
 * equal to its record (as JSON text) is nothing, a difference is stored as this process's record and
 * toasted at the next tick if that record is still the latest (each row and value once per process).
 * A difference against another process's record younger than DEFER_MS waits. `memo` is updated.
 */
export function adoptStep(entries: readonly DeckSetting[], live: Map<string, unknown>, stored: StoredMap, selfPid: number, now: number, memo: AdoptMemo): { store: StoredMap; toasts: string[] } {
  const store: StoredMap = {}
  const toasts: string[] = []
  for (const entry of entries) {
    const record = stored[entry.key]
    const pending = memo.pending.get(entry.key)
    if (pending !== undefined) {
      memo.pending.delete(entry.key)
      // Another process's newer record replaced this one: that process toasts.
      const said = `${entry.key}\0${shown(record?.value)}`
      if (record?.by === selfPid && record.at === pending.at && !memo.toasted.has(said)) {
        memo.toasted.add(said)
        toasts.push(`${entry.label}: ${shown(pending.old)} → ${shown(record.value)}, changed outside the deck`)
      }
    }
    if (!live.has(entry.key)) continue
    const value = live.get(entry.key)
    if (record !== undefined && JSON.stringify(record.value) === JSON.stringify(value)) continue
    if (record !== undefined && record.by !== selfPid && now - record.at < DEFER_MS) continue
    store[entry.key] = { value, by: selfPid, at: now }
    if (record !== undefined) memo.pending.set(entry.key, { at: now, old: record.value })
  }
  return { store, toasts }
}

/** <claude dir>/claude-deck/claude-stored.json. */
export async function storedPath($: EngineInterface): Promise<string> {
  return `${await claudeDir($)}/claude-deck/claude-stored.json`
}

/** The stored file's text as records, a record that is no { by, at } dropped; undefined when it is no JSON object. */
function parseRecords(text: string): StoredMap | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const records: StoredMap = {}
  for (const [key, one] of Object.entries(raw)) {
    if (typeof one === 'object' && one !== null && Number.isInteger(one.by) && typeof one.at === 'number') records[key] = { value: one.value, by: one.by, at: one.at }
  }
  return records
}

/** The stored file's records: none without the file; undefined when it is no JSON object; a read error rejects. */
async function readRecords($: EngineInterface, path: string): Promise<StoredMap | undefined> {
  return (await $.fs.exists(path)) ? parseRecords(await $.fs.read(path)) : {}
}

/**
 * Merges `changes` (undefined drops a record) into the stored file as it is now and writes it whole;
 * the records it read, or undefined (nothing written) when the file is no JSON object or `keep` refuses them.
 * Under the file's lock, so another process's write cannot land between the read and the write;
 * with `busy`, a lock another process holds writes nothing (undefined) in place of the wait.
 */
async function putRecords($: EngineInterface, path: string, changes: Record<string, StoredRecord | undefined>, keep: (now: StoredMap) => boolean = () => true, busy?: () => undefined): Promise<StoredMap | undefined> {
  const step = async (mine: () => Promise<void>): Promise<StoredMap | undefined> => {
    const now = await readRecords($, path)
    if (now === undefined || !keep(now)) return undefined
    // JSON drops a key whose value is undefined: the record goes.
    await writeWhole($, path, `${JSON.stringify({ ...now, ...changes }, null, 2)}\n`, mine)
    return now
  }
  return withFileLock($, `${path}.lock.d`, step, busy)
}

// shortcut: the pid from the own stat line (ownStat: Linux, as applied.ts); elsewhere nothing is stored or adopted.
let pid: number | undefined
export async function ownPid($: EngineInterface): Promise<number | undefined> {
  if (pid !== undefined) return pid
  // Only a good read is kept: after a failed one the next call reads again.
  const read = Number((await ownStat($)).split(' ')[0])
  if (Number.isInteger(read) && read > 0) pid = read
  return pid
}

// The held rows' record (DeckSetting.hold): its value is the settings object of the held keys that
// are set, as the launch wrapper (bin/claude) reads it and passes it to the next session as --settings.
const HELD = 'held'

/** Every record of the stored file: none when it is missing, cannot be read or is no JSON object. */
export async function readStored($: EngineInterface): Promise<StoredMap> {
  return (await readRecords($, await storedPath($)).catch(() => undefined)) ?? {}
}

/** The held settings object: {} with no record; undefined when the stored file is no JSON object or cannot be read. */
export async function readHeld($: EngineInterface): Promise<Record<string, unknown> | undefined> {
  const records = await readRecords($, await storedPath($)).catch(() => undefined)
  const value = records?.[HELD]?.value
  return records === undefined ? undefined : isObject(value) ? value : {}
}

/** `node` with the key path set to `value`; undefined, or an object left empty, removes the key. */
function withPath(node: Record<string, unknown>, path: readonly string[], value: unknown): Record<string, unknown> {
  const [key, ...rest] = path
  if (key === undefined) return node
  const old = node[key]
  const next = rest.length === 0 ? value : withPath(isObject(old) ? old : {}, rest, value)
  const out = { ...node }
  if (next === undefined || (isObject(next) && Object.keys(next).length === 0)) delete out[key]
  else out[key] = next
  return out
}

/** Sets one key path of the held object (undefined unsets it) in the stored file, in the settings queue and under the file's lock; a stored file that is no JSON object is kept and the press fails. */
export async function storeHeld($: EngineInterface, path: readonly string[], value: unknown): Promise<void> {
  const by = (await ownPid($)) ?? 0
  const file = await storedPath($)
  await inSettingsQueue(() =>
    withFileLock($, `${file}.lock.d`, async mine => {
      const now = await readRecords($, file)
      if (now === undefined) throw new Error(`${file} is no JSON object: the held value is not stored`)
      const old = now[HELD]?.value
      const held = withPath(isObject(old) ? old : {}, path, value)
      await writeWhole($, file, `${JSON.stringify({ ...now, [HELD]: { value: held, by, at: Date.now() } }, null, 2)}\n`, mine)
    }),
  )
}

// Presses under way in this process: a tick adopts nothing while one runs, as its write may not have landed.
let pressing = 0
const memo: AdoptMemo = { pending: new Map(), toasted: new Set() }
// The settings file's sign (path, mtime, size) and its object at the last read.
let seen: { sign: string; settings: Record<string, unknown> } | undefined

/**
 * Stores `value` as this process's record of row `key`, then runs `write` (the press's own write):
 * a write that throws puts the replaced record back (unless another process's record replaced this
 * one) and rethrows. A store that fails (no pid, a bad stored file) leaves the press to go on.
 */
export async function storeValue($: EngineInterface, key: string, value: unknown, write: () => Promise<void> = async () => undefined): Promise<void> {
  pressing += 1
  try {
    const by = await ownPid($)
    const path = await storedPath($).catch(() => undefined)
    const mine = by === undefined ? undefined : { value, by, at: Date.now() }
    const before =
      path === undefined || mine === undefined
        ? undefined
        : await inSettingsQueue(() => putRecords($, path, { [key]: mine })).catch((err: unknown) => {
            logError($, `deck: the record of ${key} was not stored: ${err instanceof Error ? err.message : String(err)}`)
            return undefined
          })
    try {
      await write()
    } catch (err) {
      if (path !== undefined && before !== undefined) {
        const same = (now: StoredMap): boolean => now[key]?.by === mine?.by && now[key]?.at === mine?.at
        await inSettingsQueue(() => putRecords($, path, { [key]: before[key] }, same)).catch(() => undefined)
      }
      throw err
    }
  } finally {
    pressing -= 1
  }
}

/**
 * settings.json as an object, read again only when its sign (one stat) changed: the adopt tick
 * reads it every 2 s and the chat's reply rows read it per drawing, so neither does a fresh disk
 * read while the file stands. undefined when the file is missing, cannot be read or is no JSON object.
 */
async function liveSettings($: EngineInterface): Promise<Record<string, unknown> | undefined> {
  const file = await settingsPath($)
  const stat = await $.fs.stat(file).catch(() => undefined)
  if (stat === undefined) return undefined
  const sign = `${file}|${stat.mtimeMs}:${stat.size}`
  if (seen?.sign === sign) return seen.settings
  const settings = await readSettings($).then(
    read => parseObject(read.text),
    () => undefined,
  )
  if (settings === undefined) return undefined
  seen = { sign, settings }
  return settings
}

/**
 * One adopt tick, in the settings queue: settings.json read again only when its sign changed (one
 * stat), the /config rows from $.config.list(), then the stored file. A settings file or a stored
 * file that cannot be read or parsed skips the tick, as a press under way does. True when it stored anything.
 */
export async function adoptTick($: EngineInterface): Promise<boolean> {
  return inSettingsQueue(async () => {
    const self = await ownPid($)
    if (pressing > 0 || self === undefined) return false
    const settings = await liveSettings($)
    if (settings === undefined) return false
    const rows = await $.config.list()
    const path = await storedPath($)
    const stored = await readRecords($, path).catch(() => undefined)
    if (stored === undefined) return false
    const live = new Map<string, unknown>()
    for (const entry of OWNED) {
      const row = entry.applies === 'config' ? rows.find(one => one.key === entry.target) : undefined
      // A /config row this Claude Code does not list has no live value.
      if (entry.applies !== 'config' || row !== undefined) live.set(entry.key, claudeCurrent(entry, row, settings))
    }
    const { store, toasts } = adoptStep(OWNED, live, stored, self, Date.now(), memo)
    const lines = toasts.length > TOASTS_MAX ? [`${toasts.length} values changed outside deck are stored`] : toasts
    for (const text of lines) $.ui.toast(text, { timeoutMs: TOAST_MS })
    if (Object.keys(store).length === 0) return false
    // Every session sees an outside change in the same 2 s: one stores it, the others skip (a queue of
    // them outlasts the lock's 6 s wait) and find it stored at their next tick, or try again.
    const unchanged = (now: StoredMap): boolean => Object.keys(store).every(key => now[key]?.at === stored[key]?.at)
    return (await putRecords($, path, store, unchanged, () => undefined)) !== undefined
  })
}
