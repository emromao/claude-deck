// Forced and inert claude rows. Forced: a scope above the user file sets the row to another value
// (the managed settings dir, the session's --settings, local and project files, the user file's
// modelSettings entry of the session's model for the auto compact window), or the process's start env
// sets an env row's name no settings layer sets: Claude Code lays the settings' env over the start env.
// Inert: some scope sets an env name the row's requiresEnvAbsent names, with any value.
// Pure checks first, then the layer reads through $, then the session toast and its watch.
import type { EngineInterface } from 'claude-code'

import { cacheHome, isObject } from './config'
import { MODEL_IDS, sameJson } from './claude'
import { cut, HINT_MAX } from './grid'
import { logError } from './health-log'
import { DECK_LIST } from './list'
import { ownStartEnv } from './run'
import { parseObject, readSettings } from './settings-file'
import { ownPid } from './stored'
import type { DeckSetting } from '../types'

// Where Claude Code reads file-based managed settings (Linux and WSL first, then macOS); Windows has none.
export const MANAGED_DIRS = ['/etc/claude-code', '/Library/Application Support/ClaudeCode']

type Layer = Record<string, unknown>

/**
 * What a claude row's value comes from: the managed settings, the --settings, local and project layers and
 * the user file as objects (undefined: none, or unreadable), the start env (ownStartEnv, SHELL_NAMES
 * only: the live env already holds the settings' env), and the user file's modelSettings entry of the session's model.
 * `wrapper`: the launch wrapper's --settings file of this process (bin/claude), undefined when it
 * started without one.
 */
export type DeckLayers = { managed?: Layer; flag?: Layer; local?: Layer; project?: Layer; user?: Layer; shell?: Record<string, string>; modelSettings?: Layer; wrapper?: Layer }

type Scope = 'managed' | 'shell' | 'flag' | 'local' | 'project' | 'modelSettings' | 'user'
// The scopes over the user file's value, highest first: the first one that sets a row decides its value.
// The start env comes last and counts only where no settings layer, the user file included, sets the name.
const ABOVE: readonly Scope[] = ['managed', 'flag', 'local', 'project', 'modelSettings', 'shell']
// The scopes an inert row's env name is looked for in, the first one that sets it named: the settings
// layers before the start env, so the named scope is the one whose value runs.
const INERT: readonly Scope[] = ['managed', 'flag', 'local', 'project', 'user', 'shell']
// Claude Code's saved-flags switch, read from the start env only: with it set, a session with telemetry off
// reads the flags saved on disk, so the telemetry names leave a flag row with effect.
const SAVED_FLAGS = 'CLAUDE_CODE_GB_DISK_CACHE_WHEN_TELEMETRY_OFF'
const TELEMETRY_OFF: readonly string[] = ['DISABLE_TELEMETRY', 'DO_NOT_TRACK', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']
// Every start env name the checks below read: each row's own and the ones that make it inert.
const SHELL_NAMES: readonly string[] = [
  ...new Set([SAVED_FLAGS, ...DECK_LIST.flatMap(one => [...(one.applies === 'env' && one.target ? [one.target] : []), ...(one.targets ?? []), ...[one.requiresEnvAbsent ?? []].flat()])]),
]
// The settings keys a modelSettings.<model> entry of the user file holds over the top-level key.
const MODEL_KEYS: readonly string[] = ['autoCompactWindow']


/** The value at a key path of an object; undefined when a step is missing or no object. */
function at(node: unknown, path: readonly string[]): unknown {
  return path.reduce<unknown>((one, key) => (isObject(one) ? one[key] : undefined), node)
}

/** One scope as a settings object: the start env as its `env`, the model entry's MODEL_KEYS only. */
function layerOf(layers: DeckLayers, scope: Scope): Layer | undefined {
  if (scope === 'shell') return layers.shell === undefined ? undefined : { env: layers.shell }
  if (scope === 'modelSettings') return layers.modelSettings === undefined ? undefined : Object.fromEntries(MODEL_KEYS.map(key => [key, layers.modelSettings?.[key]]))
  return layers[scope]
}

/** An envFlags row's names one `env` object sets, as text; undefined when it sets none. */
function flagsIn(entry: DeckSetting, env: unknown): Record<string, string> | undefined {
  const set = (entry.targets ?? []).filter(name => at(env, [name]) !== undefined)
  return set.length === 0 ? undefined : Object.fromEntries(set.map(name => [name, String(at(env, [name]))]))
}

/** An envFlags row's On over an env: every name "1" or "true", inverted for an inverted row (an absence is On). */
function flagsOn(entry: DeckSetting, env: Record<string, string>): boolean {
  return (entry.targets ?? []).every(name => (env[name] === '1' || env[name] === 'true') !== (entry.invert === true))
}

/** A row's value in one settings object as the row writes it: an env row's name as text, a deny row's rule true when there, an envFlags row's names it sets; undefined when unset, for a /config row and for a deck row. */
function valueIn(entry: DeckSetting, layer: Layer | undefined): unknown {
  const target = entry.target ?? ''
  if (entry.applies === 'settings') return at(layer, target.split('.'))
  if (entry.applies === 'cacheTtl') return at(layer, [target])
  if (entry.applies === 'modelEffort') return at(layer, ['modelSettings', target, 'effortLevel'])
  if (entry.applies === 'permissionMode') return at(layer, ['permissions', 'defaultMode'])
  if (entry.applies === 'envFlags') return flagsIn(entry, at(layer, ['env']))
  if (entry.applies === 'env') {
    const value = at(layer, ['env', target])
    return value === undefined ? undefined : String(value)
  }
  if (entry.applies === 'deny') {
    const deny = at(layer, ['permissions', 'deny'])
    return Array.isArray(deny) && deny.includes(target) ? true : undefined
  }
  return undefined
}

/**
 * The start env's part of a row no settings layer above the user file sets: an env row's name while the
 * user file leaves it unset and, for a bool row, gives another state than the row's default; an envFlags
 * row's names the user file leaves unset. Undefined otherwise, and for every other row.
 */
function shellValue(entry: DeckSetting, shell: unknown, user: unknown): unknown {
  if (shell === undefined) return undefined
  if (entry.applies === 'env') {
    if (user !== undefined) return undefined
    return entry.type === 'bool' && (shell === 'true' || shell === '1') === (entry.default === true) ? undefined : shell
  }
  if (entry.applies !== 'envFlags') return undefined
  const own = (user ?? {}) as Record<string, string>
  const left = Object.entries(shell as Record<string, string>).filter(([name]) => !(name in own))
  return left.length === 0 ? undefined : Object.fromEntries(left)
}

/** A value as a note shows it: a text as it is, a bool On or Off, anything else as JSON. */
function shownOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'On' : 'Off'
  return JSON.stringify(value)
}

/**
 * The note of a row a scope above the user file forces, `"<value> wins: <scope>"` cut to the hint
 * column; undefined when the highest scope that sets the row sets the user file's value, or none sets
 * it. The start env counts last, only for what no settings layer sets (shellValue). A value of any JSON type counts, an object's key order aside; an envFlags row compares its On
 * with the scope's names over the user file's. A held row whose flag value is the launch wrapper's
 * (its own --settings file holds that value) is not forced: the flag layer is the held value.
 */
export function forcedNote(entry: DeckSetting, layers: DeckLayers): string | undefined {
  const user = valueIn(entry, layers.user)
  for (const scope of ABOVE) {
    const set = valueIn(entry, layerOf(layers, scope))
    const value = scope === 'shell' ? shellValue(entry, set, user) : set
    if (value === undefined) continue
    if (scope === 'flag' && entry.hold !== undefined && layers.wrapper !== undefined && sameJson(value, valueIn(entry, layers.wrapper))) return undefined
    let shown: string
    if (entry.applies === 'envFlags') {
      const own = (user ?? {}) as Record<string, string>
      const on = flagsOn(entry, { ...own, ...(value as Record<string, string>) })
      if (on === flagsOn(entry, own)) return undefined
      shown = on ? 'On' : 'Off'
    } else {
      if (sameJson(value, user)) return undefined
      shown = shownOf(value)
    }
    const wins = ` wins: ${scope}`
    return cut(shown, HINT_MAX - wins.length) + wins
  }
  return undefined
}

/**
 * The note of a row some scope makes inert: `"inert: <scope> sets <name>"`, the first scope (managed, flag, local, project, user, then shell) whose env sets one of the row's requiresEnvAbsent names with any value, and the first such name; undefined when none does. A readsSavedFlags row drops the telemetry names while the start env holds the saved-flags switch.
 * shortcut: any value counts, but Claude Code reads DO_NOT_TRACK and CLAUDE_CODE_DISABLE_FEATURE_FLAGS as booleans, so `=0` gives a false note; parse the value per name if that shows.
 */
export function inertNote(entry: DeckSetting, layers: DeckLayers): string | undefined {
  const lifted = entry.readsSavedFlags === true && Boolean(layers.shell?.[SAVED_FLAGS])
  const names = [entry.requiresEnvAbsent ?? []].flat().filter(one => !(lifted && TELEMETRY_OFF.includes(one)))
  for (const scope of INERT) {
    const name = names.find(one => at(layerOf(layers, scope), ['env', one]) !== undefined)
    if (name !== undefined) return cut(`inert: ${scope} sets ${name}`, HINT_MAX)
  }
  return undefined
}

// The managed keys that merge per entry name instead of by the object rules.
const BY_NAME: readonly string[] = ['extraKnownMarketplaces', 'managedMcpServers']

function mergeInto(base: Layer, over: Layer): Layer {
  const out: Layer = { ...base }
  for (const [key, value] of Object.entries(over)) {
    const had = out[key]
    out[key] =
      key === 'fallbackModel'
        ? value
        : BY_NAME.includes(key) && isObject(had) && isObject(value)
          ? { ...had, ...value }
          : Array.isArray(had) && Array.isArray(value)
            ? [...had, ...(value as unknown[]).filter(one => !had.some(two => JSON.stringify(two) === JSON.stringify(one)))]
            : isObject(had) && isObject(value)
              ? mergeInto(had, value)
              : value
  }
  return out
}

/**
 * The managed settings' docs in read order as one object, by Claude Code's merge rules: a list
 * combines with the duplicates of its JSON text gone (first-seen order), an object merges key by
 * key, `fallbackModel` and anything else replaces, and `extraKnownMarketplaces` and
 * `managedMcpServers` merge shallowly, an entry with the same name replaced whole.
 */
export function mergeManaged(docs: Layer[]): Layer {
  return docs.reduce<Layer>(mergeInto, {})
}

/**
 * The managed settings of the first dir that holds a `managed-settings.json` or a
 * `managed-settings.d/` dir, as the merged object (the main file first, then the drop-ins by name,
 * hidden and non-json names skipped, a file that is no JSON object skipped); undefined when no dir
 * holds either or nothing reads.
 */
export async function readManaged($: EngineInterface): Promise<Record<string, unknown> | undefined> {
  for (const dir of MANAGED_DIRS) {
    const main = `${dir}/managed-settings.json`
    const dropinDir = `${dir}/managed-settings.d`
    const [mainThere, dirThere, names] = await Promise.all([
      $.fs.exists(main).catch(() => false),
      $.fs.exists(dropinDir).catch(() => false),
      $.fs.list(dropinDir).catch(() => []),
    ])
    if (!mainThere && !dirThere) continue
    const docs: Layer[] = []
    const base = await $.fs.read(main).then(parseObject).catch(() => undefined)
    if (base !== undefined) docs.push(base)
    const dropins = names
      .map(one => one.name)
      .filter(name => !name.startsWith('.') && name.endsWith('.json'))
      .sort()
    for (const name of dropins) {
      const one = await $.fs.read(`${dropinDir}/${name}`).then(parseObject).catch(() => undefined)
      if (one !== undefined) docs.push(one)
    }
    // The first dir that holds the files decides, even when none of them parses.
    return docs.length > 0 ? mergeManaged(docs) : undefined
  }
  return undefined
}

/** The user file's modelSettings entry of a model: by the name as given, else by its id (an alias mapped, a `[1m]` suffix dropped). */
function modelEntry(user: Layer | undefined, model: string | undefined): Layer | undefined {
  if (!model) return undefined
  const base = model.replace(/\[1m\]$/, '')
  const found = at(user, ['modelSettings', model]) ?? at(user, ['modelSettings', MODEL_IDS[base] ?? base])
  return isObject(found) ? found : undefined
}

/** The settings files' layers and the --settings one, each read once; a layer that cannot be read is none. */
export async function readFileLayers($: EngineInterface): Promise<Pick<DeckLayers, 'managed' | 'flag' | 'local' | 'project' | 'user'>> {
  const source = (one: 'flag' | 'local' | 'project'): Promise<Layer | undefined> =>
    $.settings.read({ source: one }).then(
      (read: unknown) => (isObject(read) ? read : undefined),
      () => undefined,
    )
  const [managed, flag, local, project, user] = await Promise.all([
    readManaged($),
    source('flag'),
    source('local'),
    source('project'),
    readSettings($)
      .then(read => parseObject(read.text))
      .catch(() => undefined),
  ])
  return { managed, flag, local, project, user }
}

/** Every layer a row's value comes from, each file read once; a layer that cannot be read is none. `shell`: the start env when the caller has it. */
export async function readLayers($: EngineInterface, shell?: DeckLayers['shell']): Promise<DeckLayers> {
  const [files, started, model, wrapper] = await Promise.all([
    readFileLayers($),
    shell ?? ownStartEnv($, SHELL_NAMES),
    $.session.model().catch(() => undefined),
    readWrapperFile($).catch(() => undefined),
  ])
  return { ...files, shell: started, modelSettings: modelEntry(files.user, model), wrapper }
}

/**
 * This process's launch wrapper file, <cache dir>/claude-deck/session-settings/<pid>.json (cacheHome; bin/claude
 * writes it under its own pid, then execs Claude Code, which keeps the pid); undefined when there is none.
 * shortcut: a dead session's file left under a pid reused without the wrapper reads as this one's (the sweep keeps a live pid's file); at worst the no-wrapper note is missing. Check the file's mtime against the process start if that shows.
 */
export async function readWrapperFile($: EngineInterface): Promise<Layer | undefined> {
  const [cache, pid] = await Promise.all([cacheHome($), ownPid($)])
  if (!cache || pid === undefined) return undefined
  return $.fs.read(`${cache}/claude-deck/session-settings/${pid}.json`).then(parseObject, () => undefined)
}

type Warned = { forced: string[]; inert: string[] }

/** The labels of the claude rows a scope forces and of the inert ones, in list order. */
function warnedRows(layers: DeckLayers): Warned {
  const rows = DECK_LIST.filter(one => one.section === 'claude')
  return {
    forced: rows.filter(one => forcedNote(one, layers) !== undefined).map(one => one.label),
    inert: rows.filter(one => inertNote(one, layers) !== undefined).map(one => one.label),
  }
}

/** One toast line naming the forced, then the inert rows; undefined when there are none. */
function warningLine(rows: Warned): string | undefined {
  const parts = [rows.forced.length > 0 ? `forced rows: ${rows.forced.join(', ')}` : '', rows.inert.length > 0 ? `inert rows: ${rows.inert.join(', ')}` : ''].filter(one => one !== '')
  return parts.length === 0 ? undefined : `deck: ${parts.join('; ')}`
}

/** The line naming this session's forced and inert claude rows; undefined when there are none. */
export async function sessionWarnings($: EngineInterface): Promise<string | undefined> {
  return warningLine(warnedRows(await readLayers($)))
}

// The rows this process toasted, as `forced:<label>` and `inert:<label>`: each one once.
const toasted = new Set<string>()
const FORCED_MS = 10_000
let watching = false
let ticking = false

// The watch's start env: it never changes, so the first good read serves every later tick.
const watched: Pick<DeckLayers, 'shell'> = {}

/** One toast naming the forced and inert rows this process has not toasted yet; nothing when there are none. `memo` keeps the start env between ticks. */
export async function forcedTick($: EngineInterface, memo: Pick<DeckLayers, 'shell'> = {}): Promise<void> {
  const layers = await readLayers($, memo.shell)
  memo.shell = layers.shell
  const rows = warnedRows(layers)
  const fresh = { forced: rows.forced.filter(one => !toasted.has(`forced:${one}`)), inert: rows.inert.filter(one => !toasted.has(`inert:${one}`)) }
  for (const one of fresh.forced) toasted.add(`forced:${one}`)
  for (const one of fresh.inert) toasted.add(`inert:${one}`)
  const line = warningLine(fresh)
  if (line !== undefined) $.ui.toast(line)
}

/** From session.start: a tick now (the session's toast), then one every 10 s in this process (a row forced later); a tick still running skips the next. */
export function startForcedWatch($: EngineInterface): void {
  const tick = (): void => {
    if (ticking) return
    ticking = true
    void forcedTick($, watched)
      .catch(err => logError($, `deck: the forced rows: ${err}`))
      .finally(() => {
        ticking = false
      })
  }
  tick()
  if (watching) return
  watching = true
  $.clock.every(FORCED_MS, tick)
}
