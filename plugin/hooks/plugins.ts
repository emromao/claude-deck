// The plugins tab's lists, as claude-load.sh turns them on and off: the installed plugins
// (installed_plugins.json, On/Off in enabledPlugins), the user skills (a folder in skills/ or
// skills.disabled/, Name only in skillOverrides; a plugin's skills follow their plugin, since Claude
// does not apply skillOverrides to them), the MCP servers (deniedMcpServers for ~/.claude.json's, enabled/disabledMcpjsonServers for the
// project's .mcp.json) and a fixed list of recommended plugins. Pure list readers and merges of
// ~/.claude/settings.json, then the reads and writes through $. Of ~/.claude.json only the server
// names and this project's /mcp off list are read, never written: the file holds MCP credentials.
import type { EngineInterface } from 'claude-code'

import { claudeDir, claudeJsonOf, isObject } from './config'
import type { DeckLayers } from './forced'
import { inFileLock, parseObject, readSettings, writeSettings } from './settings-file'
import { ensureDir, runAtRoot } from './run'

/** One installed plugin: its key `<name>@<marketplace>` and whether one install is user scope. */
export type InstalledPlugin = { key: string; name: string; marketplace: string; user: boolean }

/** A skill's state: On, its name only in the list (`name-only`), or Off. */
export type SkillState = 'on' | 'name-only' | 'off'

/** Where a user skill's folder is: ~/.claude/skills or ~/.claude/skills.disabled. */
export type SkillPlace = 'skills' | 'disabled'

/** One recommended plugin: its label, its key and the marketplace's source. */
export type Recommended = { label: string; key: string; source: string }

export const RECOMMENDED: readonly Recommended[] = [
  { label: 'mattpocock', key: 'mattpocock-skills@mattpocock', source: 'mattpocock/skills' },
  { label: 'ponytail', key: 'ponytail@ponytail', source: 'DietrichGebert/ponytail' },
]

// Mods deck can drive from its own rows: contextmon, the compact suggestion (Economy tab, Compaction).
export const MODS: readonly Recommended[] = [
  { label: 'contextmon', key: 'contextmon@contextmon', source: 'emromao/contextmon' },
]

/** The plugins of installed_plugins.json's text (version 2: `plugins` keyed `<name>@<marketplace>`), in file order; a bad file has none. */
export function installedPlugins(text: string | undefined): InstalledPlugin[] {
  const plugins = text === undefined ? undefined : parseObject(text)?.plugins
  if (!isObject(plugins)) return []
  return Object.entries(plugins).map(([key, installs]) => {
    const user = Array.isArray(installs) && installs.some(one => isObject(one) && one.scope === 'user')
    const at = key.lastIndexOf('@')
    return {
      key,
      name: at < 0 ? key : key.slice(0, at),
      marketplace: at < 0 ? '' : key.slice(at + 1),
      user,
    }
  })
}

/** The installed plugin of this key, else the same name from another marketplace (the first in file order). */
export function pluginFor(plugins: readonly InstalledPlugin[], key: string): InstalledPlugin | undefined {
  const name = key.slice(0, key.lastIndexOf('@'))
  return plugins.find(one => one.key === key) ?? plugins.find(one => one.name === name)
}

/** What one settings file's enabledPlugins says of a plugin; undefined when it does not name it. */
export function pluginSet(plugin: InstalledPlugin, settings: Record<string, unknown> | undefined): boolean | undefined {
  const enabled = settings?.enabledPlugins
  const value = isObject(enabled) ? enabled[plugin.key] : undefined
  return typeof value === 'boolean' ? value : undefined
}

// The settings layers that can name a plugin, in Claude Code's order: the first one that does decides its state.
const PLUGIN_SCOPES = ['managed', 'flag', 'local', 'project', 'user'] as const

/** The scope whose enabledPlugins decides a plugin's state, and that state; undefined when none names it. The managed scope locks the plugin. */
export function pluginDecider(plugin: InstalledPlugin, layers: DeckLayers | undefined): { scope: (typeof PLUGIN_SCOPES)[number]; on: boolean } | undefined {
  for (const scope of PLUGIN_SCOPES) {
    const on = pluginSet(plugin, layers?.[scope])
    if (on !== undefined) return { scope, on }
  }
  return undefined
}

/** The deciding scope's On or Off; absent from every scope is Claude's default: On for a user-scope install. */
export function pluginOn(plugin: InstalledPlugin, layers: DeckLayers | undefined): boolean {
  return pluginDecider(plugin, layers)?.on ?? plugin.user
}

/** True only when the deciding scope says false: an install of another scope that none names is not known to be off. */
export function pluginSetOff(plugin: InstalledPlugin, layers: DeckLayers | undefined): boolean {
  return pluginDecider(plugin, layers)?.on === false
}

/**
 * The settings file with one object key's entry set, or removed for `undefined` (an emptied object
 * goes); undefined when the file, or that key's value, is no JSON object.
 */
function mergeEntry(text: string | undefined, key: string, name: string, value: unknown): string | undefined {
  const settings = parseObject(text)
  if (settings === undefined) return undefined
  const had = settings[key] ?? {}
  if (!isObject(had)) return undefined
  const next: Record<string, unknown> = { ...had, [name]: value }
  if (value === undefined) delete next[name]
  return `${JSON.stringify({ ...settings, [key]: Object.keys(next).length > 0 ? next : undefined }, null, 2)}\n`
}

/** The settings file with `enabledPlugins[key]` set to `on`, every other key kept; undefined when no JSON object. */
export function mergePlugin(text: string | undefined, key: string, on: boolean): string | undefined {
  return mergeEntry(text, 'enabledPlugins', key, on)
}

/** The settings file with `skillOverrides[name]` set, or removed for `undefined` (an emptied map goes). */
export function mergeSkillOverride(text: string | undefined, name: string, value: string | undefined): string | undefined {
  return mergeEntry(text, 'skillOverrides', name, value)
}

/** A skill's state from where its folder is and its skillOverrides entry. */
export function skillState(place: SkillPlace, override: unknown): SkillState {
  if (place === 'disabled' || override === 'off') return 'off'
  return override === 'name-only' ? 'name-only' : 'on'
}

/** The names of `mcpServers` in a ~/.claude.json or .mcp.json text; a bad file has none. Only names leave this function. */
export function mcpServerNames(text: string | undefined): string[] {
  const servers = text === undefined ? undefined : parseObject(text)?.mcpServers
  return isObject(servers) ? Object.keys(servers) : []
}

/** The servers /mcp turned off in project `cwd`: the string entries of `projects[cwd].disabledMcpServers` of a parsed ~/.claude.json; none for any other shape. */
export function mcpOffInProject(claudeJson: unknown, cwd: string): Set<string> {
  const projects = isObject(claudeJson) ? claudeJson.projects : undefined
  const project = isObject(projects) ? projects[cwd] : undefined
  const list = isObject(project) ? project.disabledMcpServers : undefined
  return new Set(Array.isArray(list) ? list.filter((one): one is string => typeof one === 'string') : [])
}

/** True when a deniedMcpServers list holds `{ serverName: name }`. */
export function mcpDenied(list: unknown, name: string): boolean {
  return Array.isArray(list) && list.some(one => isObject(one) && one.serverName === name)
}

/** True when the managed settings deny the server by name: it shows Off, locked. */
export function managedDenies(managed: Record<string, unknown> | undefined, name: string): boolean {
  return mcpDenied(managed?.deniedMcpServers, name)
}

/**
 * The settings file with one array key's list replaced by `change(list)` (an emptied list goes);
 * undefined when the file is no JSON object or the key holds no array.
 */
function mergeList(text: string | undefined, key: string, change: (list: unknown[]) => unknown[]): string | undefined {
  const settings = parseObject(text)
  if (settings === undefined) return undefined
  const had = settings[key] ?? []
  if (!Array.isArray(had)) return undefined
  const list = change(had)
  return `${JSON.stringify({ ...settings, [key]: list.length > 0 ? list : undefined }, null, 2)}\n`
}

/** The settings file with `{ serverName: name }` added to (`off`) or removed from deniedMcpServers; every other entry kept. */
export function mergeMcpDenied(text: string | undefined, name: string, off: boolean): string | undefined {
  return mergeList(text, 'deniedMcpServers', list => {
    const kept = list.filter(one => !(isObject(one) && one.serverName === name))
    return off ? [...kept, { serverName: name }] : kept
  })
}

/** A project server is On when enabledMcpjsonServers names it, or all are enabled and disabledMcpjsonServers does not. */
export function mcpjsonOn(settings: Record<string, unknown> | undefined, name: string): boolean {
  const named = (key: string): boolean => Array.isArray(settings?.[key]) && (settings[key] as unknown[]).includes(name)
  return named('enabledMcpjsonServers') || (settings?.enableAllProjectMcpServers === true && !named('disabledMcpjsonServers'))
}

/** The settings file with a project server's name moved into enabledMcpjsonServers (`on`) or disabledMcpjsonServers. */
export function mergeMcpjson(text: string | undefined, name: string, on: boolean): string | undefined {
  const add = (list: unknown[]): unknown[] => (list.includes(name) ? list : [...list, name])
  const drop = (list: unknown[]): unknown[] => list.filter(one => one !== name)
  const once = mergeList(text, on ? 'enabledMcpjsonServers' : 'disabledMcpjsonServers', add)
  return once === undefined ? undefined : mergeList(once, on ? 'disabledMcpjsonServers' : 'enabledMcpjsonServers', drop)
}

/** A recommended plugin: its On/Off if installed by name from any marketplace, else its two install commands. */
export function recommendedState(
  entry: Recommended,
  plugins: readonly InstalledPlugin[],
  layers: DeckLayers | undefined,
): { installed: boolean; on: boolean; commands: string[] } {
  const plugin = pluginFor(plugins, entry.key)
  if (plugin !== undefined) return { installed: true, on: pluginOn(plugin, layers), commands: [] }
  return { installed: false, on: false, commands: [`claude plugin marketplace add ${entry.source}`, `claude plugin install ${entry.key}`] }
}

/** Writes ~/.claude/settings.json as `merge` makes it, in the queue; a file that is no JSON object stays. */
export async function writeMerged($: EngineInterface, merge: (text: string | undefined) => string | undefined): Promise<void> {
  await inFileLock($, mine => writeSettings($, mine, text => {
    const merged = merge(text)
    if (merged === undefined) throw new Error('~/.claude/settings.json, or the key it changes, is not what deck can merge; nothing changed')
    return merged
  }))
}

/**
 * Sets a user skill: Off parks its folder in skills.disabled/ (made when missing), On and Name only
 * bring it to skills/; then its skillOverrides entry is `name-only` for Name only, else removed. A
 * name already in the target folder is refused, nothing moved or written; so is a bad settings file.
 * The move never clobbers nor nests (`mv -n`: a target made after the check is left alone; no -T,
 * which BSD mv lacks), and the settings are written only once the source is gone and the target is there.
 */
export async function setUserSkill($: EngineInterface, claudeDir: string, name: string, place: SkillPlace, want: SkillState): Promise<void> {
  await inFileLock($, async mine => {
    const merge = (text: string | undefined): string => {
      const merged = mergeSkillOverride(text, name, want === 'name-only' ? 'name-only' : undefined)
      if (merged === undefined) throw new Error('~/.claude/settings.json, or its skillOverrides, is not a JSON object; nothing changed')
      return merged
    }
    // A bad settings file stops here, before the move.
    merge((await readSettings($)).text)
    const to: SkillPlace = want === 'off' ? 'disabled' : 'skills'
    if (to !== place) {
      const dirOf = (one: SkillPlace): string => `${claudeDir}/${one === 'skills' ? 'skills' : 'skills.disabled'}`
      const target = `${dirOf(to)}/${name}`
      if (await $.fs.exists(target)) throw new Error(`${target} already exists; nothing moved`)
      await ensureDir($, dirOf(to))
      const source = `${dirOf(place)}/${name}`
      const moved = await runAtRoot($, ['mv', '-n', '--', source, target])
      if (moved.exitCode !== 0) throw new Error(moved.stderr.trim() || `mv: exit code ${moved.exitCode}`)
      // mv -n skips an existing target with exit code 0 on some versions: the folders say whether it moved.
      if ((await $.fs.exists(source)) || !(await $.fs.exists(target))) throw new Error(`${source} was not moved to ${target}; settings not changed`)
    }
    await writeSettings($, mine, text => {
      const merged = merge(text)
      return merged === text ? undefined : merged
    })
  })
}

/** The folders under `dir` that hold a SKILL.md, sorted; a missing folder has none. */
async function skillDirs($: EngineInterface, dir: string): Promise<string[]> {
  const entries = await $.fs.list(dir).catch(() => [])
  const names = entries.filter(one => one.kind === 'dir' || one.isLink).map(one => one.name)
  const found = await Promise.all(names.map(async name => ((await $.fs.exists(`${dir}/${name}/SKILL.md`).catch(() => false)) ? name : undefined)))
  return found.filter((one): one is string => one !== undefined).sort()
}

/** One row per user skill, by name; a name in both folders is the skills/ one, marked `alsoParked`. */
export function userSkillsOf(on: readonly string[], parked: readonly string[]): { name: string; place: SkillPlace; alsoParked: boolean }[] {
  return [
    ...on.map(name => ({ name, place: 'skills' as const, alsoParked: parked.includes(name) })),
    ...parked.filter(name => !on.includes(name)).map(name => ({ name, place: 'disabled' as const, alsoParked: false })),
  ].sort((a, b) => a.name.localeCompare(b.name))
}

/** What the plugins tab draws, read once per drawing; a missing file or folder reads as an empty list. */
export type PluginsTab = {
  claudeDir: string
  plugins: InstalledPlugin[]
  userSkills: { name: string; place: SkillPlace; alsoParked: boolean }[]
  userServers: string[]
  projectServers: string[]
  /** The servers /mcp turned off in this session's project (mcpOffInProject). */
  offInProject: Set<string>
}

/** Reads the tab's lists. */
export async function readPluginsTab($: EngineInterface): Promise<PluginsTab> {
  const [dir, claude, home, cwd] = await Promise.all([claudeDir($), $.env.get('CLAUDE_CONFIG_DIR'), $.env.get('HOME'), $.session.cwd()])
  // An unreadable file reads as missing here: the tab still draws its other lists.
  const readOrNone = (path: string): Promise<string | undefined> => $.fs.read(path).catch(() => undefined)
  const [installed, on, parked, userFile, projectFile] = await Promise.all([
    readOrNone(`${dir}/plugins/installed_plugins.json`),
    skillDirs($, `${dir}/skills`),
    skillDirs($, `${dir}/skills.disabled`),
    readOrNone(claudeJsonOf({ CLAUDE_CONFIG_DIR: claude, HOME: home }) ?? ''),
    readOrNone(`${cwd}/.mcp.json`),
  ])
  return {
    claudeDir: dir,
    plugins: installedPlugins(installed),
    userSkills: userSkillsOf(on, parked),
    userServers: mcpServerNames(userFile),
    projectServers: mcpServerNames(projectFile),
    offInProject: mcpOffInProject(parseObject(userFile), cwd),
  }
}
