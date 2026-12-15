// The ponytail plugin's files as deck changes them: whether it is installed (installed_plugins.json),
// its band flag (<claude dir>/.ponytail-band) and its default level (defaultMode in
// <config dir>/ponytail/config.json, as `/ponytail default <level>` writes it). Pure functions, and
// the reads and writes through $.
import type { EngineInterface } from 'claude-code'

import type { DeckSetting } from '../types'
import { claudeDirOf, isObject } from './config'
import { inSettingsQueue } from './settings-file'
import { readOrNone, runAtRoot, writeWhole } from './run'

/** Ponytail's levels; its own default is full. */
export const PONYTAIL_LEVELS: readonly string[] = ['off', 'lite', 'full', 'ultra']

function parsed(text: string | undefined): unknown {
  try {
    return text === undefined ? undefined : JSON.parse(text)
  } catch {
    return undefined
  }
}

/** Ponytail's config file: under $XDG_CONFIG_HOME when set, else under ~/.config. */
export function ponytailConfigPath(env: { XDG_CONFIG_HOME?: string; HOME?: string }): string {
  return env.XDG_CONFIG_HOME ? `${env.XDG_CONFIG_HOME}/ponytail/config.json` : `${env.HOME}/.config/ponytail/config.json`
}

/** True when installed_plugins.json's text lists a `ponytail@…` plugin; a missing or bad file is false. */
export function ponytailInstalled(text: string | undefined): boolean {
  const file = parsed(text)
  return isObject(file) && isObject(file.plugins) && Object.keys(file.plugins).some(key => key.startsWith('ponytail@'))
}

/** The band flag's text shows the band unless it is `off` (absent: shown, as ponytail reads it). */
export function bandShown(text: string | undefined): boolean {
  return text?.trim() !== 'off'
}

/** The config's defaultMode when it is one of the levels, else full. */
export function effortOf(text: string | undefined): string {
  const file = parsed(text)
  const mode = isObject(file) ? file.defaultMode : undefined
  return typeof mode === 'string' && PONYTAIL_LEVELS.includes(mode) ? mode : 'full'
}

/** The config's text with defaultMode set to `level`, every other key kept; a missing file starts
 *  from {}, a present one that is no JSON object refuses: the write would drop its other keys. */
export function withEffort(text: string | undefined, level: string): string {
  const file = parsed(text)
  if (text !== undefined && !isObject(file)) throw new Error('ponytail config.json is not a JSON object; nothing changed')
  return JSON.stringify({ ...(isObject(file) ? file : {}), defaultMode: level }, null, 2)
}

async function paths($: EngineInterface): Promise<{ claudeDir: string; config: string }> {
  const [claude, xdg, home] = await Promise.all([$.env.get('CLAUDE_CONFIG_DIR'), $.env.get('XDG_CONFIG_HOME'), $.env.get('HOME')])
  if (!home && !(claude && xdg)) throw new Error('HOME is not set')
  return { claudeDir: claudeDirOf({ CLAUDE_CONFIG_DIR: claude, HOME: home }), config: ponytailConfigPath({ XDG_CONFIG_HOME: xdg, HOME: home }) }
}

/** Whether ponytail is installed, and the Band and Effort rows' values. */
export async function readPonytail($: EngineInterface): Promise<{ installed: boolean; band: boolean; effort: string }> {
  const { claudeDir, config } = await paths($)
  const [plugins, band, effort] = await Promise.all([
    readOrNone($, `${claudeDir}/plugins/installed_plugins.json`),
    readOrNone($, `${claudeDir}/.ponytail-band`),
    readOrNone($, config),
  ])
  return { installed: ponytailInstalled(plugins), band: bandShown(band), effort: effortOf(effort) }
}

/**
 * Sets one ponytail row: the band writes `on` or `off` to its flag (read on every render); the effort
 * merges defaultMode into ponytail's config, in the settings queue, then runs /ponytail:ponytail <level>
 * so this session switches too (one turn). A config that is no JSON object is kept as .bad-<epoch ms>
 * first, as deck's own config.json is; a switch that fails after the write is a toast, not a failed row.
 */
export async function setPonytail($: EngineInterface, entry: DeckSetting, value: boolean | string): Promise<void> {
  const { claudeDir, config } = await paths($)
  if (entry.target === 'band') return writeWhole($, `${claudeDir}/.ponytail-band`, value === true ? 'on' : 'off')
  const level = String(value)
  await inSettingsQueue(async () => {
    let text = await readOrNone($, config)
    if (text !== undefined && !isObject(parsed(text))) {
      const bad = `${config}.bad-${Date.now()}`
      const moved = await runAtRoot($, ['mv', '--', config, bad])
      // Never write over a bad file that could not be kept.
      if (moved.exitCode !== 0) throw new Error(`ponytail config.json is not a JSON object, and it could not be kept as ${bad}: ${moved.stderr.trim()}`)
      $.ui.toast(`deck: ponytail config.json was not a JSON object; kept as ${bad}`)
      text = undefined
    }
    // The temp file's $.fs.write creates ~/.config/ponytail when it is missing (ponytail's band relies on this too).
    await writeWhole($, config, withEffort(text, level))
  })
  await $.command.run({ command: 'ponytail:ponytail', args: level }).catch((err: unknown) =>
    $.ui.toast(`deck: ponytail default set to ${level}; the session switch failed: ${err instanceof Error ? err.message : String(err)}`),
  )
}
