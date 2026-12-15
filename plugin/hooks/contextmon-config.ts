import type { EngineInterface } from 'claude-code'

import { claudeDir, configPath, dropSettings, storedValue } from './config'
import { installedPlugins, pluginFor, type InstalledPlugin } from './plugins'
import { readOrNone, withFileLock, writeWhole } from './run'
import { inSettingsQueue, parseObject } from './settings-file'

// The contextmon plugin's config file is the contract; deck does not import the plugin.
export type ContextmonConfig = {
  enabled: boolean; answerTimeoutMin: number; onTimeout: 'nothing' | 'compact'
  pruneEnabled: boolean; pruneThresholdTokens: number; pruneKeepTurns: number; pruneIdle: boolean; pruneInsideTurn: boolean
}

export const CONTEXTMON_DEFAULTS: ContextmonConfig = {
  enabled: true, answerTimeoutMin: 10, onTimeout: 'nothing',
  pruneEnabled: false, pruneThresholdTokens: 10000, pruneKeepTurns: 1, pruneIdle: true, pruneInsideTurn: true,
}
export const CONTEXTMON_NOTE = 'install contextmon: Plugins tab'
export const CONTEXTMON_OFF_NOTE = 'contextmon is off: Plugins tab'

const RANGES = { answerTimeoutMin: [0, 50], pruneThresholdTokens: [1000, 500000], pruneKeepTurns: [0, 10] } as const
const KEYS = Object.keys(CONTEXTMON_DEFAULTS) as (keyof ContextmonConfig)[]
const OLD_KEYS = ['economy.compactAsk', 'economy.compactAskTimeout', 'economy.compactAskOnTimeout'] as const

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function timeoutAction(value: unknown): value is ContextmonConfig['onTimeout'] {
  return value === 'nothing' || value === 'compact'
}

function checked(key: keyof ContextmonConfig, value: unknown): ContextmonConfig[keyof ContextmonConfig] | undefined {
  if (typeof CONTEXTMON_DEFAULTS[key] === 'boolean') return typeof value === 'boolean' ? value : undefined
  if (key === 'onTimeout') return timeoutAction(value) ? value : undefined
  if (!finiteNumber(value)) return undefined
  const [min, max] = RANGES[key as keyof typeof RANGES]
  const whole = Math.round(value) || 0
  return whole >= min && whole <= max ? whole : undefined
}

export function contextmonPlugin(text: string | undefined): InstalledPlugin | undefined {
  return pluginFor(installedPlugins(text), 'contextmon@contextmon')
}

export function contextmonPath(claudeDir: string): string {
  return `${claudeDir}/contextmon/config.json`
}

export function parseContextmon(text: string | undefined): ContextmonConfig {
  const raw = parseObject(text)
  return Object.fromEntries(KEYS.map(key => [key, checked(key, raw?.[key]) ?? CONTEXTMON_DEFAULTS[key]])) as ContextmonConfig
}

export async function readContextmon($: EngineInterface): Promise<{ plugin: InstalledPlugin | undefined; config: ContextmonConfig }> {
  const dir = await claudeDir($).catch(() => undefined)
  if (dir === undefined) return { plugin: undefined, config: parseContextmon(undefined) }
  const [plugins, config] = await Promise.all([
    readOrNone($, `${dir}/plugins/installed_plugins.json`).catch(() => undefined),
    readOrNone($, contextmonPath(dir)).catch(() => undefined),
  ])
  return { plugin: contextmonPlugin(plugins), config: parseContextmon(config) }
}

function held(value: number, [min, max]: readonly [number, number]): number {
  return Math.min(max, Math.max(min, Math.round(value)))
}

export function migratedConfig(stored: Record<string, unknown>): Partial<ContextmonConfig> | undefined {
  if (!OLD_KEYS.some(key => Object.hasOwn(stored, key))) return undefined
  const [threshold, timeout, action] = OLD_KEYS.map(key => stored[key])
  const config: Partial<ContextmonConfig> = {}
  // A numeric threshold is a percent with no known base: only 0 (off) carries over.
  if (threshold === 0) config.enabled = false
  if (finiteNumber(timeout)) config.answerTimeoutMin = held(timeout, RANGES.answerTimeoutMin)
  if (timeoutAction(action)) config.onTimeout = action
  return config
}

export async function migrateCompactAsk($: EngineInterface): Promise<boolean> {
  const { keys, wrote } = await inSettingsQueue(async () => {
    const stored: Record<string, unknown> = {}
    for (const key of OLD_KEYS) {
      const value = await storedValue($, key)
      if (value !== undefined) stored[key] = value
    }
    const config = migratedConfig(stored)
    if (config === undefined) return { keys: [], wrote: false }
    const path = contextmonPath(await claudeDir($))
    // shortcut: the lock guards deck sessions only; the plugin itself does not take it.
    const wrote = await withFileLock($, `${path}.lock`, async () => {
      // An existing file keeps its own values and gains only the keys it lacks, as migrateColdGuard does.
      const file = parseObject(await readOrNone($, path))
      if (!file) throw new Error('contextmon config is not a JSON object')
      const added = Object.entries(config).filter(([key]) => !Object.hasOwn(file, key))
      if (added.length === 0) return false
      await writeWhole($, path, `${JSON.stringify(Object.assign(file, Object.fromEntries(added)), null, 2)}\n`)
      return true
    })
    if (wrote) $.ui.toast('deck: the compact suggestion moved to the contextmon plugin; your timeout values are kept; set the threshold in tokens. See the Plugins tab.')
    return { keys: Object.keys(stored), wrote }
  })
  if (keys.length > 0) await dropSettings($, keys)
  return wrote
}

export async function migrateColdGuard($: EngineInterface): Promise<boolean> {
  return inSettingsQueue(async () => {
    const key = 'economy.coldGuard'
    const stored = parseObject(await readOrNone($, await configPath($)))
    const guard = stored?.[key]
    if (typeof guard !== 'boolean') return false
    const min = stored?.['economy.coldGuardMinTokens']
    const path = contextmonPath(await claudeDir($))
    const wrote = await withFileLock($, `${path}.lock`, async () => {
      const config = parseObject(await readOrNone($, path))
      if (!config) throw new Error('contextmon config is not a JSON object')
      const addGuard = !Object.hasOwn(config, 'coldGuard')
      const addMin = !Object.hasOwn(config, 'coldGuardMinTokens') && finiteNumber(min) && min >= 10000 && min <= 1000000
      if (!addGuard && !addMin) return false
      if (addGuard) config.coldGuard = guard
      if (addMin) config.coldGuardMinTokens = Math.round(min)
      await writeWhole($, path, JSON.stringify(config, null, 2) + '\n')
      return true
    })
    await dropSettings($, [key])
    if (wrote) $.ui.toast('deck: the cold-send guard moved to the contextmon plugin. See /contextmon.')
    return wrote
  })
}

// The deck keys of the loop handoff and the contextmon keys they move to.
const HANDOFF_KEYS = { 'hooks.loopHandoff': 'loopHandoff', 'economy.loopHandoffCalls': 'loopHandoffCalls', 'economy.loopHandoffStop': 'loopHandoffStop', 'economy.loopHandoffWrites': 'loopHandoffWrites' } as const

/** `value` as contextmon's `key` takes it, a count rounded to a whole one; undefined when it is no valid value. */
function handoffValue(key: string, value: unknown): boolean | number | string | undefined {
  if (key === 'loopHandoff') return typeof value === 'boolean' ? value : undefined
  if (key === 'loopHandoffWrites') return typeof value === 'string' ? value : undefined
  if (!finiteNumber(value)) return undefined
  const whole = Math.round(value) || 0
  return whole >= 1 && whole <= 100 ? whole : undefined
}

export async function migrateLoopHandoff($: EngineInterface): Promise<boolean> {
  return inSettingsQueue(async () => {
    const stored = parseObject(await readOrNone($, await configPath($))) ?? {}
    const old = Object.entries(HANDOFF_KEYS).filter(([from]) => Object.hasOwn(stored, from))
    if (old.length === 0) return false
    const path = contextmonPath(await claudeDir($))
    const wrote = await withFileLock($, `${path}.lock`, async () => {
      const config = parseObject(await readOrNone($, path))
      if (!config) throw new Error('contextmon config is not a JSON object')
      const added = old.map(([from, to]) => [to, handoffValue(to, stored[from])] as const)
        .filter(([to, value]) => value !== undefined && !Object.hasOwn(config, to))
      if (added.length === 0) return false
      await writeWhole($, path, JSON.stringify({ ...config, ...Object.fromEntries(added) }, null, 2) + '\n')
      return true
    })
    await dropSettings($, old.map(([from]) => from))
    if (wrote) $.ui.toast('deck: the loop handoff moved to the contextmon plugin. See /contextmon.')
    return wrote
  })
}

export const OLD_DIET_KEYS: readonly string[] = [
  '', 'Holdout', 'BashChars', 'BashLines', 'McpChars', 'McpLines', 'Chars',
  'Lines', 'McpRw', 'MinGain', 'Failures', 'FileViews', 'DropErrors', 'LineClip',
  'GrepCut', 'DataLines', 'JsonMinify', 'JsonTable', 'Logs', 'LogLines', 'LogGzip',
  'LogFileViews', 'Diffs', 'DiffContext', 'Paths', 'Commands', 'CommandFamilies', 'Wrappers',
].map(suffix => 'economy.outputDiet' + suffix)

export function shortenLevelFor(stored: Record<string, unknown>): 'off' | 'high' {
  return stored['economy.outputDiet'] === true ? 'high' : 'off'
}

export async function migrateShorten($: EngineInterface): Promise<boolean> {
  return inSettingsQueue(async () => {
    const stored = parseObject(await readOrNone($, await configPath($)))
    if (!stored || !OLD_DIET_KEYS.some(key => Object.hasOwn(stored, key))) return false
    const path = contextmonPath(await claudeDir($))
    const wrote = await withFileLock($, `${path}.lock`, async () => {
      const config = parseObject(await readOrNone($, path))
      if (!config) throw new Error('contextmon config is not a JSON object')
      if (Object.hasOwn(config, 'shortenLevel')) return false
      await writeWhole($, path, `${JSON.stringify({ ...config, shortenLevel: shortenLevelFor(stored) }, null, 2)}\n`)
      return true
    })
    await dropSettings($, OLD_DIET_KEYS)
    return wrote
  })
}
