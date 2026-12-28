import type { EngineInterface } from 'claude-code'

import { claudeDir } from './config'
import { installedPlugins, pluginFor, type InstalledPlugin } from './plugins'
import { readOrNone } from './run'
import { parseObject } from './settings-file'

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
