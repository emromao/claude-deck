// The settings values' checks and the config file, <claude dir>/claude-deck/config.json, which holds only
// the values the operator changed: pure merge functions, the ones that read and write it through $, and
// the watch that reloads it in every open session.
import type { EngineInterface } from 'claude-code'

import type { DeckAgentRule, DeckConfigState, DeckConfigValues, DeckItem, DeckSetting } from '../types'
import { fixRow, ROW_KEY, type RowTtl } from './keepalive-row'
import { DECK_LIST } from './list'
import { fileSign, runAtRoot, withFileLock, writeWhole } from './run'
import { SELECTION_COLORS } from './selection'

/** A session id as a file name: each character outside [A-Za-z0-9_-] becomes `_`, as the status line's SID. */
export function fileId(session: string): string {
  return session.replace(/[^\w-]/g, '_')
}

const SIDES: readonly unknown[] = ['left', 'right']

// The Agent tool's own model and effort values; '' is "not set". Here, not in agents.ts, because
// `effective` reads them and config.ts imports no section module (agents.ts re-exports them).
export const MODEL_CHOICES: readonly string[] = ['', 'opus', 'sonnet', 'haiku', 'fable']
export const EFFORT_CHOICES: readonly string[] = ['', 'low', 'medium', 'high', 'xhigh', 'max']

const INHERITS: Readonly<Record<string, string>> = {
  'pane.background': 'herdr.paneBg',
  // The colors rows became the Chat boxes table's User message cells (0.24.0).
  'chat.user.background': 'colors.userMessageBackground',
  'chat.user.backgroundHover': 'colors.userMessageBackgroundHover',
}

/**
 * The config atom's initial, the defaults until loadConfig. A file that reads the atom makes it there,
 * `atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)`: the validator lists a module's
 * state only from a literal reference in that file.
 */
export const DEFAULT_CONFIG: DeckConfigState = { values: effectiveValues(DECK_LIST, {}), warning: '' }

/** A plain JSON object: not null, not an array. The one copy every module uses. */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isItem(value: unknown): value is DeckItem {
  return isObject(value) && typeof value.key === 'string' && typeof value.shown === 'boolean' && SIDES.includes(value.side)
}

/** Whether one rule of an `agentRules` value is well-formed: each field absent or one it can hold; the model any sane string (an alias, a picker id, a family key). */
function isRule(value: unknown): value is DeckAgentRule {
  const oneOf = (choices: readonly string[], field: unknown) => field === undefined || (typeof field === 'string' && choices.includes(field))
  const flag = (field: unknown) => field === undefined || typeof field === 'boolean'
  const model = (field: unknown) => field === undefined || (typeof field === 'string' && field.length <= 200 && !/[\u0000-\u001f\u007f]/.test(field))
  return isObject(value) && model(value.model) && oneOf(EFFORT_CHOICES, value.effort) && flag(value.forceModel) && flag(value.forceEffort)
}

/** A keepalive row's ttl from its settings key, undefined on any other key. */
function rowTtlOf(key: string): RowTtl | undefined {
  return ROW_KEY.FiveMin === key ? 'FiveMin' : ROW_KEY.OneHour === key ? 'OneHour' : undefined
}

export function isMcpServerName(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,100}$/.test(value)
}

/** Whether `value` fully fits the entry: a number within its min and max when set, an itemList's value names each of its items once. */
export function fits(entry: DeckSetting, value: unknown): boolean {
  switch (entry.type) {
    case 'bool':
      return typeof value === 'boolean'
    case 'choice':
      return typeof value === 'string' && (entry.choices?.includes(value) === true || (entry.choicesFrom === 'mcpServers' && isMcpServerName(value)))
    case 'text':
      return typeof value === 'string'
    case 'number':
      if (entry.word !== undefined && value === entry.word) return true
      return Number.isFinite(value) && (entry.min === undefined || (value as number) >= entry.min) && (entry.max === undefined || (value as number) <= entry.max)
    case 'agentRules':
      return isObject(value)
    case 'keepalive': {
      // The value fits whole when fixRow would store it back unchanged.
      const ttl = rowTtlOf(entry.key)
      if (ttl === undefined || !isObject(value)) return false
      const fixed = fixRow(ttl, value)
      return fixed.on === value.on && fixed.profile === value.profile && fixed.waiting === value.waiting && fixed.delivered === value.delivered && fixed.mid === value.mid
    }
    case 'color':
      return value === '' || (typeof value === 'string' && /^#[0-9a-f]{6}$/.test(value))
    case 'highlight':
      return typeof value === 'string' && SELECTION_COLORS.some(one => one.hex === value)
    case 'itemList': {
      const keys = (entry.items ?? []).map(item => item.key)
      return Array.isArray(value) && value.length === keys.length && value.every(isItem) && keys.every(key => value.some(item => item.key === key))
    }
  }
  return false
}

/**
 * The stored value when it fits the entry, else the default. An itemList goes element by element:
 * its stored order stays, a bad element gets its item's default, an unknown or repeated key goes,
 * and a missing item is added at the end with its default. An agentRules value keeps each
 * well-formed rule and drops the rest.
 */
function effective(entry: DeckSetting, value: unknown): unknown {
  if (entry.type === 'agentRules') return isObject(value) ? Object.fromEntries(Object.entries(value).filter(([, rule]) => isRule(rule))) : entry.default
  if (entry.type === 'keepalive') {
    // Field-by-field fallback, not the whole row to the default: one bad field alone loses its value.
    const ttl = rowTtlOf(entry.key)
    return ttl === undefined ? entry.default : fixRow(ttl, value)
  }
  if (entry.type !== 'itemList') return fits(entry, value) ? value : entry.default
  const defaults = entry.default as DeckItem[]
  if (!Array.isArray(value)) return defaults
  const kept: DeckItem[] = []
  for (const stored of value as unknown[]) {
    const base = isObject(stored) ? defaults.find(item => item.key === stored.key) : undefined
    if (base === undefined || kept.some(item => item.key === base.key)) continue
    kept.push(isItem(stored) ? { key: base.key, shown: stored.shown, side: stored.side } : base)
  }
  return [...kept, ...defaults.filter(item => !kept.some(have => have.key === item.key))]
}

/**
 * Every listed setting's value: the stored one when its type fits the entry, else the default (an
 * INHERITS key not stored reads its old key's value first). A /config, settings.json, env or ponytail
 * entry is left out: deck's file stores nothing for it. A keybindings entry stays: deck's file
 * stores the row's press mark (pressKeys), the part of a set the keys health check judges by.
 */
export function effectiveValues(list: DeckSetting[], stored: DeckConfigValues): DeckConfigValues {
  const value = (key: string) => (stored[key] === undefined && key in INHERITS ? stored[INHERITS[key]!] : stored[key])
  return Object.fromEntries(
    list.filter(entry => entry.applies === undefined || entry.applies === 'theme' || entry.applies === 'keybindings').map(entry => [entry.key, effective(entry, value(entry.key))]),
  )
}

/** The choice after `current`, wrapping to the first; `current` itself when `choices` is empty. */
export function nextChoice(choices: readonly string[], current: string): string {
  // Any case, as the open list marks the current option (a hand-edited settings.json may hold "explanatory").
  const at = choices.findIndex(one => one.toLowerCase() === current.toLowerCase())
  return choices[(at + 1) % choices.length] ?? current
}

/** One warning per highlight entry whose stored value is no selection color, and per deck number entry
 * with both bounds whose stored value is outside them (the drawing takes the entry's default instead):
 * a value that fits never warns, an unset one neither. */
export function valueWarnings(list: DeckSetting[], stored: DeckConfigValues): string[] {
  return list.flatMap(entry => {
    const value = stored[entry.key]
    if (value === undefined || fits(entry, value)) return []
    if (entry.type === 'highlight') return [`${entry.key}: ${JSON.stringify(value)} is not one of the selection colors; using ${JSON.stringify(entry.default)}`]
    if (entry.applies === undefined && entry.type === 'number' && entry.min !== undefined && entry.max !== undefined) {
      return [`${entry.key}: ${JSON.stringify(value)} is not a number from ${entry.min} to ${entry.max}; using ${entry.default}`]
    }
    return []
  })
}

// Every number JSON.stringify writes back as it reads: 1e400 parses to Infinity, which it would write as null.
export const writable = (value: unknown): boolean =>
  typeof value === 'number' ? Number.isFinite(value) : isObject(value) || Array.isArray(value) ? Object.values(value).every(writable) : true

/**
 * The config file's text as values: none stored when missing; nothing, with a warning, when it is no JSON object;
 * its values with a warning when it holds a number deck cannot write back (writable), so a save keeps the file first.
 */
export function parseStored(text: string | undefined): { values: DeckConfigValues; warning: string } {
  if (text === undefined) return { values: {}, warning: '' }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    return { values: {}, warning: `config.json is not valid JSON (${err instanceof Error ? err.message : String(err)})` }
  }
  if (isObject(parsed)) return { values: parsed, warning: writable(parsed) ? '' : 'config.json holds a number deck cannot write back' }
  const kind = parsed === null ? 'null' : Array.isArray(parsed) ? 'an array' : `a ${typeof parsed}`
  return { values: {}, warning: `config.json holds ${kind}, not an object` }
}

/** Claude's config dir: $CLAUDE_CONFIG_DIR when set, else ~/.claude. */
export function claudeDirOf(env: { CLAUDE_CONFIG_DIR?: string; HOME?: string }): string {
  return env.CLAUDE_CONFIG_DIR ? env.CLAUDE_CONFIG_DIR : `${env.HOME}/.claude`
}

/** The user's .claude.json: beside ~/.claude, not in it; inside CLAUDE_CONFIG_DIR when that is set and non-empty. Undefined with neither variable set. */
export function claudeJsonOf(env: { CLAUDE_CONFIG_DIR?: string; HOME?: string }): string | undefined {
  return env.CLAUDE_CONFIG_DIR ? `${env.CLAUDE_CONFIG_DIR}/.claude.json` : env.HOME ? `${env.HOME}/.claude.json` : undefined
}

/** This process's Claude config dir (claudeDirOf); neither variable set is an error. */
export async function claudeDir($: EngineInterface): Promise<string> {
  const [dir, home] = await Promise.all([$.env.get('CLAUDE_CONFIG_DIR'), $.env.get('HOME')])
  if (!dir && !home) throw new Error('HOME is not set')
  return claudeDirOf({ CLAUDE_CONFIG_DIR: dir, HOME: home })
}

/** The user's cache dir as bin/claude finds it: XDG_CACHE_HOME (an empty value is unset), else ~/.cache; undefined with neither. */
export async function cacheHome($: EngineInterface): Promise<string | undefined> {
  const [xdg, home] = await Promise.all([$.env.get('XDG_CACHE_HOME'), $.env.get('HOME')])
  return xdg || (home ? `${home}/.cache` : undefined)
}

// No HOME and no CLAUDE_CONFIG_DIR throws, as claudeDir: a save never lands on a relative path.
export async function configPath($: EngineInterface): Promise<string> {
  return `${await claudeDir($)}/claude-deck/config.json`
}

// How long a transcript not found yet is not looked for again: a new session's file comes within
// seconds, and the readers ask every second.
const TRANSCRIPT_MISS_MS = 5000
// The session's transcript, shared by every reader: a hit kept for the session, a miss for
// TRANSCRIPT_MISS_MS, a failed find (one made while drawing is aborted by the next drawing, or no HOME) not at all.
let transcriptAt: { id: string; path: Promise<string | undefined>; missAt?: number } | undefined

/**
 * The session's transcript, <claude dir>/projects/<project>/<session id>.jsonl; undefined while not found.
 * `fresh` (a turn end: the transcript exists now) looks past a kept miss, and a failed find rejects for
 * that caller alone with the find's own error.
 */
export async function transcriptPath($: EngineInterface, opts?: { fresh?: boolean }): Promise<string | undefined> {
  const [id, now] = await Promise.all([$.session.id(), $.clock.now()])
  const kept = transcriptAt
  if (kept?.id === id && (kept.missAt === undefined || (!opts?.fresh && now - kept.missAt < TRANSCRIPT_MISS_MS))) {
    const path = await kept.path
    // Claude Code moves the transcript to another projects folder when a session enters a worktree.
    if (path === undefined || (await (async () => $.fs.exists(path))().catch(() => false))) return path
    if (transcriptAt !== kept) return transcriptPath($, opts)
  }
  const name = `${fileId(id)}.jsonl`
  const entry: { id: string; path: Promise<string | undefined>; missAt?: number } = { id, path: Promise.resolve(undefined) }
  // Set before any await, so two readers at once share one find.
  transcriptAt = entry
  const found = claudeDir($)
    .then(dir => runAtRoot($, ['find', `${dir}/projects`, '-maxdepth', '2', '-name', name], { timeoutMs: 5000 }))
    .then(run => run.stdout.split('\n')[0] || undefined)
  entry.path = found.then(
    path => {
      if (path === undefined) entry.missAt = now
      return path
    },
    () => {
      if (transcriptAt === entry) transcriptAt = undefined
      return undefined
    },
  )
  if (opts?.fresh) await found
  return entry.path
}

/** The config file as values; none stored without the file. A file that exists but cannot be read throws. */
async function readStored($: EngineInterface, path: string): Promise<{ values: DeckConfigValues; warning: string }> {
  return parseStored((await $.fs.exists(path)) ? await $.fs.read(path) : undefined)
}

/** The warning loadConfig gives the config file as it is now; '' when it loads clean. */
export async function configWarning($: EngineInterface): Promise<string> {
  const read = await readStored($, await configPath($))
  return [read.warning, ...valueWarnings(DECK_LIST, read.values)].filter(one => one !== '').join('; ')
}

/** One key's value as the config file stores it, a listed key or not; undefined when unset or the file is bad. */
export async function storedValue($: EngineInterface, key: string): Promise<unknown> {
  return (await readStored($, await configPath($))).values[key]
}

// By name: a later session.start replaces its feature's watcher. A watcher gets no `$` (the engine
// refuses `$` passed to a stored function), so it keeps the one of the session.start that set it.
const watchers = new Map<string, (values: DeckConfigValues) => void>()

/** `fn` is called with the values of each config load or save, so a feature starts or stops with its row; a watcher catches its own errors. */
export function watchConfig(name: string, fn: (values: DeckConfigValues) => void): void {
  watchers.set(name, fn)
}

async function setConfig($: EngineInterface, state: DeckConfigState): Promise<void> {
  await $.state.set({ plugin: 'deck', key: 'config' }, state)
  for (const fn of watchers.values()) fn(state.values)
}

/** Reads the config file into the config atom: the mod runs on the defaults where it has no good value. */
export async function loadConfig($: EngineInterface): Promise<DeckConfigState> {
  const path = await configPath($)
  const last = configSign
  // Before the read, so a save after it is a change to the next tick; a failed stat leaves the load to go on.
  const sign = await fileSign($, path).catch(() => last)
  const read = await readStored($, path)
  const state = {
    values: effectiveValues(DECK_LIST, read.values),
    warning: [read.warning, ...valueWarnings(DECK_LIST, read.values)].filter(one => one !== '').join('; '),
  }
  await setConfig($, state)
  // Not over a 'stale' (or another load's sign) set meanwhile: the next tick then loads again.
  if (configSign === last) configSign = sign
  return state
}

// The config file's sign (fileSign) at the last good load; undefined before it.
let configSign: string | undefined
// A /clear or a resume wiped the config atom: the next prompt loads it before it reads a row.
let stale = false

/**
 * A /clear or a resume (session.end): Claude Code wipes every plugin's state once the session.end
 * hooks settle, so a load there is wiped too. The next tick and the next prompt load it again.
 */
export function staleConfig(): void {
  configSign = 'stale'
  stale = true
}

/** For `prompt.submit`, before any row is read: the config again after a /clear or a resume. */
export async function freshConfig($: EngineInterface): Promise<void> {
  if (!stale) return
  stale = false
  await loadConfig($)
}

/** One watch tick: one stat of the config file, and loadConfig only when its sign is not the last good load's; true when it reloaded. */
export async function configTick($: EngineInterface): Promise<boolean> {
  if ((await fileSign($, await configPath($))) === configSign) return false
  // It records the sign itself, once the load is good: a failed one is tried again.
  await loadConfig($)
  return true
}

// The config file's saves, one after another in this process: each re-reads the file in its turn
// (a failed save does not stop the next), so two presses can never drop one another's change; the
// file's lock (withFileLock) does the same between sessions.
let saveQueue: Promise<unknown> = Promise.resolve()

/**
 * One save step: the file is re-read inside the queue and `merge` makes the next values from it
 * (returning undefined writes nothing), a file that does not parse is kept as .bad-<epoch ms> first
 * (`strict`: the save throws and leaves it), then the file is written whole and the atom reloaded.
 */
async function saveVia($: EngineInterface, merge: (values: DeckConfigValues) => DeckConfigValues | undefined, strict = false): Promise<void> {
  const run = saveQueue.then(async () => {
    const path = await configPath($)
    // Another session's save between this read and this write would be lost: the lock holds them apart.
    const saved = await withFileLock($, `${path}.lock.d`, async mine => {
      const read = await readStored($, path)
      const values = merge(read.values)
      if (values === undefined) return undefined
      let warning = ''
      if (read.warning !== '' && strict) throw new Error(`${read.warning}: an automatic save leaves it`)
      if (read.warning !== '') {
        const bad = `${path}.bad-${Date.now()}`
        await mine()
        const moved = await runAtRoot($, ['mv', '--', path, bad])
        // Never write over a bad file that could not be kept.
        if (moved.exitCode !== 0) throw new Error(`${read.warning}, and it could not be kept as ${bad}: ${moved.stderr.trim()}`)
        warning = `${read.warning}; kept as ${bad}`
      }
      await writeWhole($, path, `${JSON.stringify(values, null, 2)}\n`, mine)
      return { values, warning }
    })
    if (saved === undefined) return
    await setConfig($, {
      values: effectiveValues(DECK_LIST, saved.values),
      warning: [saved.warning, ...valueWarnings(DECK_LIST, saved.values)].filter(one => one !== '').join('; '),
    })
  })
  saveQueue = run.catch(() => undefined)
  return run
}

/** Stores one setting: re-reads the file (another session may have saved since) and merges the one change in. */
export function saveSetting($: EngineInterface, key: string, value: unknown): Promise<void> {
  return saveVia($, values => ({ ...values, [key]: value }))
}

/** saveSetting for a write no user asked for: a config file that does not parse is never replaced, the save throws. */
export function saveSettingStrict($: EngineInterface, key: string, value: unknown): Promise<void> {
  return saveVia($, values => ({ ...values, [key]: value }), true)
}

/**
 * Stores one key as `change` makes it from the value the file holds now, re-read inside the save
 * queue, so a change builds on every save before it; `change` returning its argument writes nothing.
 */
export function saveSettingChange($: EngineInterface, key: string, change: (current: unknown) => unknown): Promise<void> {
  return saveVia($, values => {
    const next = change(values[key])
    return next === values[key] ? undefined : { ...values, [key]: next }
  })
}
