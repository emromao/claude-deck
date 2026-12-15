// The claude section: Claude Code's own settings, each read from its `/config` row or from
// ~/.claude/settings.json (a key, or a name of its `env`). Pure functions for a row's view, its value
// now and its next value, then the one that applies a value through $; deck's config file stores none of them.
import type { ConfigRow, ConfigValue, EngineInterface } from 'claude-code'

import type { DeckSetting } from '../types'
import { claudeDir, configPath, nextChoice, saveSetting, saveSettingChange, storedValue } from './config'
import { CONTEXTMON_NOTE, CONTEXTMON_OFF_NOTE } from './contextmon-config'
import { cut, HINT_MAX } from './grid'
import { inFileLock, mergeDeny, parseObject, readSettings, writeCacheTtl, writeDeny, writeEnv, writeEnvFlags, writeModelEffort, writePermissionMode, writeSetting } from './settings-file'
import { writeWhole } from './run'
import { ownedRow, storeHeld, storeValue } from './stored'

// A row's note takes the panel's hint column, so each fits HINT_MAX (grid.test measures them).
export const ROW_NOTES = {
  notObject: '~/.claude/settings.json: no JSON object',
  outside: 'set outside this file',
  bypassOff: 'bypass disabled: starts in default',
  locked: 'locked by a managed setting',
  managed: 'a managed setting overrides this',
  missing: 'not in this Claude Code',
  noWrapper: 'launch wrapper Off',
  noContextmon: CONTEXTMON_NOTE,
  contextmonOff: CONTEXTMON_OFF_NOTE,
} as const
const ENV_SETS = 'env sets it: '
const WINS = ' wins: project/managed'
/** A TTL env var's note: its value, cut only when it alone is too long. */
export const envNote = (value: string): string => ENV_SETS + cut(value, HINT_MAX - ENV_SETS.length)
/** A higher layer's value (permission mode, output style) that wins over the user file's, cut only when too long. */
export const overrideNote = (value: string): string => cut(value, HINT_MAX - WINS.length) + WINS
// A per-model effort row's first step: the model's effortLevel removed.
const NOT_SET = 'Not set'
// A presets row's shown name when no preset equals the live value.
const CUSTOM = 'custom'
const BYPASS = 'bypassPermissions'
// The env name that turns prompt caching off for every request, main and subagents (there is no subagent-only off).
const CACHE_OFF = 'DISABLE_PROMPT_CACHING'
// A cache TTL step's settings value (Auto writes none), and the shown label of a value.
const TTL_VALUE: Record<string, string | undefined> = { '5 min': '5m', '1 hour': '1h' }
const TTL_LABEL: Record<string, string> = { '5m': '5 min', '1h': '1 hour' }

// A bool env row's strings, On's and Off's (undefined removes the name), where they are not "true" and "false".
const ENV_BOOL: Record<string, { on: string; off: string | undefined }> = {
  CLAUDE_CODE_FORCE_TERMINAL_IMAGES: { on: '1', off: undefined },
  // shortcut: the whole value is replaced, so a value with other capability words is lost (the row's info says so)
  CLAUDE_CODE_MODEL_CAPABILITIES: { on: 'per_turn_effort', off: undefined },
}

// shortcut: ids hard-coded from the 2.1.321 alias map; update when Claude ships a new model
export const MODEL_IDS: Readonly<Record<string, string>> = {
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-5-5',
  fable: 'claude-fable-5-2',
}

/** One claude row as the panel draws it: its value, its control, the choices a step goes through, a note ('' when none). */
export type DeckClaudeRow = {
  key: string
  label: string
  shown: string
  control: 'toggle' | 'step' | 'input' | 'none'
  options: readonly string[]
  note: string
}

/** One name of the settings' `env` as text; undefined when it or the `env` object is missing. */
function envOf(settings: Record<string, unknown>, name: string): string | undefined {
  const env = settings.env
  const value = typeof env === 'object' && env !== null ? (env as Record<string, unknown>)[name] : undefined
  return value === undefined ? undefined : String(value)
}

/** The rules of a settings object's `permissions.deny`: its strings, none when there is no array. */
export function denyOf(settings: Record<string, unknown> | undefined): string[] {
  const permissions = settings?.permissions
  const deny = typeof permissions === 'object' && permissions !== null ? (permissions as Record<string, unknown>).deny : undefined
  return Array.isArray(deny) ? deny.filter((one): one is string => typeof one === 'string') : []
}

// The rows deck wrote for the recursive delete row before its guard carried the rule alone.
const RM_RF_ROWS = ['Bash(rm -rf:*)', 'Bash(rm -fr:*)'] as const
const RM_RF_KEY = 'claude.deny.rmRf'

/**
 * At start, the recursive delete value's first store: unset, it becomes true when the user or the managed deny
 * list holds a row of RM_RF_ROWS or on a fresh install (no deck config file yet), and false on an existing
 * install with neither row. The store lands only while the value is still unset, so another start's store
 * wins. While it is true, the user file's rows go (every other key and rule stays; the managed file is never
 * touched): the value is stored first, so a start that stops between the two writes leaves true and the next
 * one removes the rows. A user file that is no JSON object stores nothing.
 */
export async function migrateRmRf($: EngineInterface, managed: Record<string, unknown> | undefined, existing?: boolean): Promise<void> {
  existing ??= await $.fs.exists(await configPath($))
  if ((await storedValue($, RM_RF_KEY)) === undefined) {
    const user = parseObject((await readSettings($)).text)
    if (user === undefined) return
    const has = (deny: string[]): boolean => RM_RF_ROWS.some(rule => deny.includes(rule))
    const on = has(denyOf(user)) || has(denyOf(managed)) || !existing
    await saveSettingChange($, RM_RF_KEY, current => current ?? on)
  }
  if ((await storedValue($, RM_RF_KEY)) !== true) return
  // Read before the lock: with no row left a start never waits on another session's lock.
  const deny = denyOf(parseObject((await readSettings($)).text))
  if (!RM_RF_ROWS.some(rule => deny.includes(rule))) return
  await inFileLock($, async () => {
    const { path, text } = await readSettings($)
    if (!RM_RF_ROWS.some(rule => denyOf(parseObject(text)).includes(rule))) return
    const merged = RM_RF_ROWS.reduce<string | undefined>((at, rule) => (at === undefined ? undefined : mergeDeny(at, rule, false)), text)
    if (merged !== undefined) await writeWhole($, path, merged)
  })
}

/** A deny row's rules: its target, then its aliases. */
function denyRules(entry: DeckSetting): string[] {
  return [entry.target ?? '', ...(entry.aliases ?? [])]
}

/** Whether a settings object's deny list holds any rule of a deny row. */
function denyHas(entry: DeckSetting, settings: Record<string, unknown> | undefined): boolean {
  const deny = denyOf(settings)
  return denyRules(entry).some(rule => deny.includes(rule))
}

/** The user file's `permissions.defaultMode`; undefined when unset. */
function permissionModeOf(settings: Record<string, unknown> | undefined): string | undefined {
  const permissions = settings?.permissions
  const value = typeof permissions === 'object' && permissions !== null ? (permissions as Record<string, unknown>).defaultMode : undefined
  return value === undefined ? undefined : String(value)
}

/** Whether a bool env row is On: "true", "1" or the entry's ENV_BOOL On word; a missing name is the entry's default (Claude's own). */
function envOn(entry: DeckSetting, value: string | undefined): boolean {
  return value === undefined ? entry.default === true : value === 'true' || value === '1' || value === ENV_BOOL[entry.target ?? '']?.on
}

/** A bool settings row's state: the stored boolean, else the entry's default. */
function settingOn(entry: DeckSetting, value: unknown): boolean {
  return typeof value === 'boolean' ? value : entry.default === true
}

/** A settings row's value at its target, a dotted target a key path as mergeSetting writes it (`worktree.baseRef`); undefined when unset. */
function settingAt(settings: Record<string, unknown> | undefined, target: string): unknown {
  return target.split('.').reduce<unknown>((node, key) => (typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[key] : undefined), settings)
}

/** Whether two JSON values are equal, an object's key order aside. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return a === b
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(key => sameJson((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]))
}

/** A presets row's name for a value: unset is the first choice with no preset (Default, Not set); else the choice whose preset equals it, else custom. */
function presetName(entry: DeckSetting, value: unknown): string {
  const presets = entry.presets ?? {}
  const choices = entry.choices ?? []
  if (value === undefined) return choices.find(one => !Object.hasOwn(presets, one)) ?? NOT_SET
  return choices.find(one => Object.hasOwn(presets, one) && sameJson(presets[one], value)) ?? CUSTOM
}

/** A split row's shown text: its array joined by the separator, any other value as text; undefined when unset. */
function splitText(entry: DeckSetting, value: unknown): string | undefined {
  return value === undefined ? undefined : Array.isArray(value) ? value.join(entry.split) : String(value)
}

/** One model's `modelSettings.<id>.effortLevel` from the settings file; undefined when unset. */
function modelEffortOf(settings: Record<string, unknown> | undefined, id: string): string | undefined {
  const models = settings?.modelSettings
  const model = typeof models === 'object' && models !== null ? (models as Record<string, unknown>)[id] : undefined
  const value = typeof model === 'object' && model !== null ? (model as Record<string, unknown>).effortLevel : undefined
  return value === undefined ? undefined : String(value)
}

/** One env name's value as the effective env holds it: the managed file's when it sets it, else the user file's. */
function effectiveEnv(settings: Record<string, unknown> | undefined, managed: Record<string, unknown> | undefined, name: string): string | undefined {
  return envOf(managed ?? {}, name) ?? envOf(settings ?? {}, name)
}

/** An envFlags row's On: every name set ("true" or "1") for a plain row, unset for an inverted one. */
function envFlagsOn(entry: DeckSetting, settings: Record<string, unknown> | undefined, managed: Record<string, unknown> | undefined): boolean {
  const set = (name: string): boolean => {
    const value = effectiveEnv(settings, managed, name)
    return value === 'true' || value === '1'
  }
  return (entry.targets ?? []).every(name => set(name) !== (entry.invert === true))
}

/** Whether the managed settings file sets (any value of) one of an envFlags row's names. */
function envFlagsManaged(entry: DeckSetting, managed: Record<string, unknown> | undefined): boolean {
  const names = managed === undefined ? undefined : managed.env
  const env = typeof names === 'object' && names !== null ? (names as Record<string, unknown>) : {}
  return (entry.targets ?? []).some(name => name in env)
}

/** A cache TTL key's env var of the same name, as Claude reads it: promptCacheTtl -> CLAUDE_CODE_PROMPT_CACHE_TTL. */
export function cacheEnvName(key: string): string {
  return `CLAUDE_CODE_${key.replace(/[A-Z]/g, one => `_${one}`).toUpperCase()}`
}

/** Whether a name is "1" in the effective env: the managed file's, else the user file's, else the process env's. */
function envOne(settings: Record<string, unknown> | undefined, managed: Record<string, unknown> | undefined, procEnv: Record<string, string | undefined>, name: string): boolean {
  return (effectiveEnv(settings, managed, name) ?? procEnv[name]) === '1'
}

/** One cache TTL row's shown value: Off while the row's disable name is "1" in the effective env, the key's label, else Auto. */
function cacheShown(entry: DeckSetting, settings: Record<string, unknown> | undefined, managed: Record<string, unknown> | undefined, procEnv: Record<string, string | undefined>): string {
  const off = entry.off
  if (off !== undefined && envOne(settings, managed, procEnv, off)) return 'Off'
  const value = settings?.[entry.target ?? '']
  return TTL_LABEL[value === undefined ? '' : String(value)] ?? 'Auto'
}

/**
 * The view of one claude entry: a `config` entry from its `/config` row (none, or locked: no control),
 * a `settings`, `env`, `deny`, `modelEffort`, `envFlags` or `cacheTtl` entry from the settings file's
 * object (none when the file is no JSON object), a deny rule also in the parsed managed settings file
 * shown locked, an envFlags row whose name the managed env sets shows that value with an override note.
 * `override` is the value a layer above the user file sets (the Output style and Permission mode rows);
 * `bypassOff`: a setting disables bypassPermissions, the Permission mode row drops it; `procEnv` is
 * the process env's say in the cache TTL rows (a TTL var wins in a note). The panel passes no
 * DISABLE_PROMPT_CACHING there (see tab-claude.tsx); a disable the managed env holds is not deck's to remove.
 */
export function claudeRow(
  entry: DeckSetting,
  row: ConfigRow | undefined,
  settings: Record<string, unknown> | undefined,
  managed: Record<string, unknown> | undefined = undefined,
  override: string | undefined = undefined,
  bypassOff = false,
  procEnv: Record<string, string | undefined> = {},
): DeckClaudeRow {
  const view = { key: entry.key, label: entry.label, options: [] as readonly string[], note: '' }
  if (entry.applies === 'settings' || entry.applies === 'env' || entry.applies === 'deny' || entry.applies === 'modelEffort' || entry.applies === 'envFlags' || entry.applies === 'permissionMode' || entry.applies === 'cacheTtl') {
    if (settings === undefined) return { ...view, shown: '—', control: 'none', note: ROW_NOTES.notObject }
    if (entry.applies === 'cacheTtl') {
      const off = entry.off
      if (off !== undefined && envOne(settings, managed, procEnv, off)) {
        // A "1" only the user file holds is deck's to leave (every step removes it); one the
        // managed file or the process env holds is not, also when the user file holds one too.
        return envOf(managed ?? {}, off) !== undefined || envOf(settings, off) === undefined
          ? { ...view, shown: 'Off', control: 'none', note: ROW_NOTES.outside }
          : { ...view, shown: 'Off', control: 'step', options: entry.choices ?? [] }
      }
      // A subagent row is Off while the main row is: caching is off for every request or for none.
      if (off === undefined && envOne(settings, managed, procEnv, CACHE_OFF)) return { ...view, shown: 'Off (main row)', control: 'none' }
      const name = cacheEnvName(entry.target ?? '')
      const envValue = effectiveEnv(settings, managed, name) ?? procEnv[name]
      return {
        ...view,
        shown: cacheShown(entry, settings, managed, procEnv),
        control: 'step',
        options: entry.choices ?? [],
        note: envValue === undefined ? '' : envNote(envValue),
      }
    }
    if (entry.applies === 'permissionMode') {
      const value = permissionModeOf(settings)
      const choices = (entry.choices ?? []).filter(one => !bypassOff || one !== BYPASS)
      const note =
        bypassOff && (override ?? value) === BYPASS
          ? ROW_NOTES.bypassOff
          : override !== undefined && override !== value
            ? overrideNote(override)
            : ''
      return { ...view, shown: value ?? NOT_SET, control: 'step', options: [NOT_SET, ...choices], note }
    }
    if (entry.applies === 'env') {
      const value = envOf(settings, entry.target ?? '')
      if (entry.type === 'bool') return { ...view, shown: envOn(entry, value) ? 'On' : 'Off', control: 'toggle' }
      return { ...view, shown: value ?? 'not set', control: 'input' }
    }
    if (entry.applies === 'deny') {
      if (denyHas(entry, managed)) return { ...view, shown: 'On', control: 'none', note: ROW_NOTES.locked }
      return { ...view, shown: denyHas(entry, settings) ? 'On' : 'Off', control: 'toggle' }
    }
    if (entry.applies === 'envFlags') {
      return { ...view, shown: envFlagsOn(entry, settings, managed) ? 'On' : 'Off', control: 'toggle', note: envFlagsManaged(entry, managed) ? ROW_NOTES.managed : '' }
    }
    if (entry.applies === 'modelEffort') {
      const value = modelEffortOf(settings, entry.target ?? '')
      return { ...view, shown: value ?? NOT_SET, control: 'step', options: [NOT_SET, ...(entry.choices ?? [])] }
    }
    const value = settingAt(settings, entry.target ?? '')
    // A bool settings row (a key /config would write into the project's settings.local.json): On/Off, its default when unset.
    if (entry.type === 'bool') return { ...view, shown: settingOn(entry, value) ? 'On' : 'Off', control: 'toggle' }
    if (entry.presets !== undefined) return { ...view, shown: presetName(entry, value), control: 'step', options: entry.choices ?? [] }
    const shown = (entry.split !== undefined ? splitText(entry, value) : value === undefined ? undefined : String(value)) ?? 'not set'
    if (entry.type === 'number' || entry.type === 'text') return { ...view, shown, control: 'input' }
    // A layer above the user file wins over it (styleOverride); /config's row is no witness, it lags a press.
    const used = entry.target === 'outputStyle' ? override : undefined
    const note = used !== undefined && used.toLowerCase() !== String(value ?? 'default').toLowerCase() ? overrideNote(used) : ''
    return { ...view, shown, control: 'step', options: entry.choices ?? [], note }
  }
  if (row === undefined) return { ...view, shown: '—', control: 'none', note: ROW_NOTES.missing }
  const shown = row.kind === 'boolean' ? (row.value === true ? 'On' : 'Off') : String(row.value)
  if (row.isLocked) return { ...view, shown, control: 'none', note: ROW_NOTES.locked }
  if (row.kind === 'boolean') return { ...view, shown, control: 'toggle' }
  if (row.kind === 'choice') return { ...view, shown, control: 'step', options: row.options ?? [] }
  return { ...view, shown, control: 'input' }
}

// Claude Code 2.1.316's own descriptions of its built-in output styles, as its style picker shows them.
const BUILT_IN_STYLES: Readonly<Record<string, string>> = {
  default: 'Claude completes coding tasks efficiently and provides concise responses',
  Proactive: 'Claude executes immediately, minimizes interruptions, and prefers action over planning',
  Explanatory: 'Claude explains its implementation choices and codebase patterns',
  Learning: 'Claude pauses and asks you to write small pieces of code for hands-on practice',
}

/** One custom output style: its name and its description ('' when the file has none). */
export type OutputStyle = { name: string; description: string }

/** One front matter field of a style file, CRLF read, quotes dropped; undefined when absent. */
function frontField(text: string, field: string): string | undefined {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? ''
  return new RegExp(`^${field}:\\s*(.+?)\\s*$`, 'm').exec(front)?.[1]?.replace(/^(["'])(.*)\1$/, '$2')
}

/** A custom output style's name: its front matter's `name:`, else the file name without `.md` (as Claude Code names it). */
export function styleName(file: string, text: string): string {
  return frontField(text, 'name') ?? file.replace(/\.md$/, '')
}

/** Every style's description by name: the built-ins', then the custom styles'. */
export function styleAbout(styles: readonly OutputStyle[]): Record<string, string> {
  return { ...BUILT_IN_STYLES, ...Object.fromEntries(styles.map(one => [one.name, one.description])) }
}

/** An open step row's list, as drawn under it: each option's value, its label (● on the current one, any case) and its description ('' when none). */
export function optionList(view: DeckClaudeRow, current: unknown, about: Readonly<Record<string, string>> = {}): { value: string; label: string; about: string }[] {
  return view.options.map(value => ({ value, label: `${value.toLowerCase() === String(current ?? '').toLowerCase() ? '●' : ' '} ${value}`, about: about[value] ?? '' }))
}

/** The Output style entry with the custom styles' names after its built-ins, each name once; any other entry as it is. */
export function withStyles(entry: DeckSetting, styles: readonly string[]): DeckSetting {
  return entry.target === 'outputStyle' ? { ...entry, choices: [...new Set([...(entry.choices ?? []), ...styles])] } : entry
}

/** The styles in one folder, each name after `prefix`; none without the folder, a file that cannot be read skipped. */
async function stylesIn($: EngineInterface, dir: string, prefix: string): Promise<OutputStyle[]> {
  if (!(await $.fs.exists(dir))) return []
  const files = (await $.fs.list(dir)).filter(one => one.kind !== 'dir' && one.name.endsWith('.md')).map(one => one.name)
  const styles = await Promise.all(
    files.sort().map(name => $.fs.read(`${dir}/${name}`).then(text => ({ name: prefix + styleName(name, text), description: frontField(text, 'description') ?? '' }), () => undefined)),
  )
  return styles.filter((one): one is OutputStyle => one !== undefined)
}

/** deck's own styles (output-styles/, named `<plugin>:<name>` as Claude Code names a plugin's), then the custom styles in the claude dir's output-styles (none with no HOME and no CLAUDE_CONFIG_DIR). */
export async function outputStyles($: EngineInterface): Promise<OutputStyle[]> {
  // shortcut: user styles and deck's own; a project's .claude/output-styles and other plugins' styles are not offered.
  const dir = await claudeDir($).catch(() => undefined)
  const [own, user] = await Promise.all([stylesIn($, `${$.plugin.root}/output-styles`, `${$.plugin.name}:`), dir === undefined ? [] : stylesIn($, `${dir}/output-styles`, '')])
  return [...own, ...user]
}

/** One key path's string value in the highest settings layer above the user file (project, local, flag, policy) that sets one; undefined when none does. */
export async function settingOverride($: EngineInterface, path: readonly string[]): Promise<string | undefined> {
  const sources = ['project', 'local', 'flag', 'policy'] as const
  const at = (layer: unknown): unknown => path.reduce<unknown>((node, key) => (typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[key] : undefined), layer)
  const values = await Promise.all(sources.map(source => $.settings.read({ source }).then(at, () => undefined)))
  return values.filter((value): value is string => typeof value === 'string').at(-1)
}

/** Whether the merged settings hold `permissions.disableBypassPermissionsMode: "disable"`: Claude refuses bypass then; false when they cannot be read. */
export async function bypassDisabled($: EngineInterface): Promise<boolean> {
  const permissions = await $.settings.read({ key: 'permissions' }).catch(() => undefined)
  return typeof permissions === 'object' && permissions !== null && (permissions as Record<string, unknown>).disableBypassPermissionsMode === 'disable'
}

/** A settings row's value as claudeCurrent gives it from the file's: a presets row's shown name, a split row's joined text (what a press or a typed field gives setClaude), a bool row's On. */
function settingCurrent(entry: DeckSetting, value: unknown): unknown {
  if (entry.presets !== undefined) return presetName(entry, value)
  if (entry.split !== undefined) return splitText(entry, value)
  return entry.type === 'bool' ? settingOn(entry, value) : value
}

/** An env row's value as claudeCurrent gives it from the name's text (undefined: unset). */
function envCurrent(entry: DeckSetting, value: string | undefined): unknown {
  return entry.type === 'bool' ? envOn(entry, value) : value
}

/** The value one claude entry holds now, as nextClaudeValue takes it: a bool env row's On is true, a number env row's the text, a deny row's the rule being in the user file, an envFlags row's the effective On. */
export function claudeCurrent(entry: DeckSetting, row: ConfigRow | undefined, settings: Record<string, unknown> | undefined, managed: Record<string, unknown> | undefined = undefined): unknown {
  if (entry.applies === 'settings') return settingCurrent(entry, settingAt(settings, entry.target ?? ''))
  if (entry.applies === 'modelEffort') return modelEffortOf(settings, entry.target ?? '') ?? NOT_SET
  if (entry.applies === 'permissionMode') return permissionModeOf(settings) ?? NOT_SET
  if (entry.applies === 'cacheTtl') return cacheShown(entry, settings, managed, {})
  if (entry.applies === 'envFlags') return envFlagsOn(entry, settings, managed)
  if (entry.applies === 'deny') return denyHas(entry, settings)
  if (entry.applies !== 'env') return row?.value
  return envCurrent(entry, settings === undefined ? undefined : envOf(settings, entry.target ?? ''))
}

/** A settings row's value as setClaude writes it (undefined removes the key): a presets name's preset (none for Default, Not set), a split text's non-empty parts, an emptied field none. */
function settingWritten(entry: DeckSetting, value: unknown): unknown {
  if (entry.presets !== undefined) return typeof value === 'string' && Object.hasOwn(entry.presets, value) ? entry.presets[value] : undefined
  if (entry.split !== undefined) {
    const parts = String(value ?? '').split(entry.split).filter(one => one !== '')
    return parts.length > 0 ? parts : undefined
  }
  // An emptied number or text field arrives as null (a text's empty string counts empty too); null is
  // no settings value of Claude's.
  return value === null || (entry.type === 'text' && value === '') ? undefined : value
}

/** An env row's text as setClaude writes it (undefined removes the name): a bool's On or Off string, an emptied field none. */
function envWritten(entry: DeckSetting, value: unknown): string | undefined {
  const strings = ENV_BOOL[entry.target ?? ''] ?? { on: 'true', off: 'false' }
  if (entry.type === 'bool') return value === true ? strings.on : strings.off
  return value === null || value === '' ? undefined : (value as string | undefined)
}

/** The value claudeCurrent reads back once setClaude wrote `value` (the managed file aside): what a press stores (stored.ts). */
export function pressedValue(entry: DeckSetting, value: unknown): unknown {
  if (entry.applies === 'settings') return settingCurrent(entry, settingWritten(entry, value))
  if (entry.applies === 'env') {
    const written = envWritten(entry, value)
    return envCurrent(entry, written === undefined ? undefined : String(written))
  }
  if (entry.applies === 'modelEffort') return value === null || value === NOT_SET ? NOT_SET : value
  if (entry.applies === 'envFlags') return value === true
  // A cache TTL step reads back as its own name, a /config row as the value set.
  return value
}

// A held row's note: its value reaches the next session only, through the launch wrapper (bin/claude).
const HELD_NOTE = 'next session'
const NO_WRAPPER = ' · this session: no wrapper'

/** A held row's value in the held settings object, as the panel shows it: Not set, On or Off for a bool, else the text. */
function heldShown(entry: DeckSetting, value: unknown): string {
  if (value === undefined) return NOT_SET
  if (entry.type === 'bool') return value === true || value === 'true' || value === '1' ? 'On' : 'Off'
  return String(value)
}

/**
 * A held row's view (DeckSetting.hold): the held value from `held` (deck's stored held object), a
 * text row a field, any other a step with Not set first (a bool's On and Off, a /config row's options);
 * `wrapped`: this session started through the wrapper, else the note says it did not; `on`: deck's
 * Launch wrapper switch, whose Off greys the row (no control, the value kept) for a launch that
 * carries nothing.
 */
export function heldRow(entry: DeckSetting, row: ConfigRow | undefined, held: Record<string, unknown>, wrapped: boolean, on = true): DeckClaudeRow {
  const note = on ? (wrapped ? HELD_NOTE : HELD_NOTE + NO_WRAPPER) : ROW_NOTES.noWrapper
  const view = { key: entry.key, label: entry.label, shown: heldShown(entry, settingAt(held, entry.hold ?? '')), note }
  if (!on) return { ...view, control: 'none', options: [] }
  if (entry.type === 'text') return { ...view, control: 'input', options: [] }
  const options = entry.type === 'bool' ? ['On', 'Off'] : (entry.choices ?? row?.options ?? [])
  return { ...view, control: 'step', options: [NOT_SET, ...options] }
}

/** A held row's value as the panel's open list marks it and its field starts with: a text row's text (undefined: unset), else the shown step. */
export function heldCurrent(entry: DeckSetting, held: Record<string, unknown>): unknown {
  const value = settingAt(held, entry.hold ?? '')
  return entry.type === 'text' ? (value === undefined ? undefined : String(value)) : heldShown(entry, value)
}

/** A held press's value as stored (undefined: unset): a bool's On or Off as true or false, an env name's as "true" or "false", a text trimmed. */
function heldWritten(entry: DeckSetting, value: unknown): unknown {
  const text = typeof value === 'string' ? value.trim() : value
  if (text === undefined || text === null || text === '' || text === NOT_SET) return undefined
  if (entry.type !== 'bool') return String(text)
  const on = text === 'On' || text === true
  return entry.hold?.startsWith('env.') ? String(on) : on
}

/** The value a press sets: a toggle flips (undefined counts as Off), a step goes to the next option; else `current`. */
export function nextClaudeValue(view: DeckClaudeRow, current: unknown): unknown {
  if (view.control === 'toggle') return current !== true
  if (view.control === 'step') return nextChoice(view.options, String(current ?? ''))
  return current
}

/** A claude-tab row deck stores itself (no applies): a bool an On/Off toggle, a choice a step through its options, a number its value typed in a field. */
export function deckRow(entry: DeckSetting, value: unknown): DeckClaudeRow {
  if (entry.type === 'bool') return { key: entry.key, label: entry.label, options: [], note: '', shown: value === true ? 'On' : 'Off', control: 'toggle' }
  if (entry.type === 'choice') return { key: entry.key, label: entry.label, options: entry.choices ?? [], note: '', shown: String(value ?? ''), control: 'step' }
  return { key: entry.key, label: entry.label, options: [], note: '', shown: value === null || value === undefined ? 'not set' : String(value), control: 'input' }
}

/** A number env row's typed text: the digits to write, a whole number outside the bounds clamped to the nearest one, undefined (empty: the name removed), or null when it is no whole number. */
export function envNumberInput(text: string, min?: number, max?: number): string | undefined | null {
  const typed = text.trim()
  if (typed === '') return undefined
  if (!/^[0-9]+$/.test(typed)) return null
  return String(Math.min(Math.max(Number(typed), min ?? -Infinity), max ?? Infinity))
}

/** A settings number row's typed text: the number to write, a whole number outside the bounds clamped to the nearest one, null (empty: the key removed), or undefined when it is no whole number. */
export function numberInput(text: string, min?: number, max?: number): number | null | undefined {
  const typed = text.trim()
  if (typed === '') return null
  if (!/^[0-9]+$/.test(typed)) return undefined
  return Math.min(Math.max(Number(typed), min ?? -Infinity), max ?? Infinity)
}

/**
 * Applies one claude value: a `/config` row through $.config.set (a deny is an error), a settings key
 * or an env name in the file (a bool env row's true or false as its On or Off string), a deny rule
 * through writeDeny, a model's effortLevel through writeModelEffort, an envFlags row's names through
 * writeEnvFlags (inverted, Off writes the "1"s), the permission mode through writePermissionMode, a
 * cache TTL step through writeCacheTtl. A row deck owns (stored.ts) stores the value it reads back
 * first, so no deck process's tick takes this write for a change made outside the deck. A held row
 * writes deck's stored file only (storeHeld): neither settings.json nor /config, so no running session
 * re-reads its context; the next one gets it from the launch wrapper.
 */
export async function setClaude($: EngineInterface, entry: DeckSetting, value: unknown): Promise<void> {
  if (entry.hold !== undefined) return storeHeld($, entry.hold.split('.'), heldWritten(entry, value))
  if (!ownedRow(entry)) return applyClaude($, entry, value)
  return storeValue($, entry.key, pressedValue(entry, value), () => applyClaude($, entry, value))
}

async function applyClaude($: EngineInterface, entry: DeckSetting, value: unknown): Promise<void> {
  // A claude-tab row with no applies is deck's own (Cleanup temp files days): deck's config file, an emptied field removes the key.
  if (entry.applies === undefined) return saveSetting($, entry.key, value === null ? undefined : value)
  const target = entry.target ?? ''
  // A presets row writes the picked name's value, a split row the typed text's parts as an array.
  if (entry.applies === 'settings') return writeSetting($, target, settingWritten(entry, value))
  if (entry.applies === 'deny') {
    if (value === true) return writeDeny($, target, true)
    for (const rule of denyRules(entry)) await writeDeny($, rule, false)
    return
  }
  if (entry.applies === 'modelEffort') return writeModelEffort($, target, value === null || value === NOT_SET ? undefined : (value as string))
  if (entry.applies === 'permissionMode') return writePermissionMode($, value === null || value === NOT_SET ? undefined : (value as string))
  if (entry.applies === 'cacheTtl') return writeCacheTtl($, target, entry.off, TTL_VALUE[value as string])
  if (entry.applies === 'envFlags') {
    const on = value === true
    return writeEnvFlags($, entry.targets ?? [], entry.invert === true ? !on : on)
  }
  if (entry.applies === 'env') return writeEnv($, target, envWritten(entry, value))
  // The row's writer changes settings.json too: in the locked queue, so no deck read-decide-write runs across it.
  const answer = await inFileLock($, () => $.config.set({ key: target, value: value as ConfigValue }))
  if (answer.deny !== undefined) throw new Error(`${entry.label}: ${answer.deny}`)
}
