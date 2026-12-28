// deck's own Claude Code theme: the colors section's values as <claude dir>/themes/claude-deck.json,
// and the switch that sets the `/config` theme row to it, keeping the earlier theme in
// <claude dir>/claude-deck/theme-previous.json to restore it. Pure functions, then
// the one that applies them through $.
import { atom, read } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { DeckConfigValues, DeckSetting } from '../types'
import { claudeDir, DEFAULT_CONFIG, parseStored } from './config'
import { DECK_LIST } from './list'
import { inFileLock, mergeSetting, parseObject, writeSettings } from './settings-file'
import { runAtRoot, writeWhole } from './run'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

/** The theme row's value for deck's theme file. */
export const THEME_REF = 'custom:claude-deck'

/** The engine's ThemeKey values, in list order: a Text color that names one draws the theme's color in use. */
export const THEME_KEYS: readonly string[] = [
  'text',
  'inverseText',
  'inactive',
  'subtle',
  'suggestion',
  'remember',
  'success',
  'error',
  'warning',
  'merged',
  'claude',
  'permission',
  'planMode',
  'autoAccept',
  'promptBorder',
  'bashBorder',
  'ide',
  'diffAdded',
  'diffRemoved',
  'diffAddedDimmed',
  'diffRemovedDimmed',
  'diffAddedWord',
  'diffRemovedWord',
]

/**
 * The color picker's presets in 3 blocks of 5-wide rows: bright (a hue per row, light to dark),
 * muted for a dark background (the same hues, 1 light tone over 4 darker ones), and the greys white
 * to black. The first palette's hexes stay, so a stored one keeps a name (the user box's defaults:
 * charcoal grey, slate grey); a stored dusty tone, dropped for abyss, shows as its hex.
 */
export const COLOR_BLOCKS: readonly (readonly { name: string; hex: string }[])[] = [
  [
    { name: 'pale red', hex: '#f3c7cb' }, { name: 'light red', hex: '#ea9da3' }, { name: 'red', hex: '#e06c75' }, { name: 'dark red', hex: '#a32932' }, { name: 'deep red', hex: '#6a1b21' },
    { name: 'pale orange', hex: '#eed9c6' }, { name: 'light orange', hex: '#e1bc9a' }, { name: 'orange', hex: '#d19a66' }, { name: 'dark orange', hex: '#9d642f' }, { name: 'deep orange', hex: '#66411f' },
    { name: 'pale yellow', hex: '#f5e6cb' }, { name: 'light yellow', hex: '#eed5a7' }, { name: 'yellow', hex: '#e5c07b' }, { name: 'dark yellow', hex: '#a37829' }, { name: 'deep yellow', hex: '#6a4e1b' },
    { name: 'pale green', hex: '#d9e9cd' }, { name: 'light green', hex: '#bbd7a7' }, { name: 'green', hex: '#98c379' }, { name: 'dark green', hex: '#608d3f' }, { name: 'deep green', hex: '#3e5c29' },
    { name: 'pale teal', hex: '#c2e5e9' }, { name: 'light teal', hex: '#91cfd7' }, { name: 'teal', hex: '#56b6c2' }, { name: 'dark teal', hex: '#368b96' }, { name: 'deep teal', hex: '#235b61' },
    { name: 'pale blue', hex: '#c3e0f9' }, { name: 'light blue', hex: '#96caf4' }, { name: 'blue', hex: '#61afef' }, { name: 'dark blue', hex: '#296ca3' }, { name: 'deep blue', hex: '#1b466a' },
    { name: 'pale purple', hex: '#e9cbf2' }, { name: 'light purple', hex: '#d9a5e8' }, { name: 'purple', hex: '#c678dd' }, { name: 'dark purple', hex: '#8729a3' }, { name: 'deep purple', hex: '#581b6a' },
    { name: 'pale pink', hex: '#ffc9e8' }, { name: 'light pink', hex: '#ffa4d8' }, { name: 'pink', hex: '#ff79c6' }, { name: 'dark pink', hex: '#a3296f' }, { name: 'deep pink', hex: '#6a1b48' },
  ],
  [
    { name: 'mist red', hex: '#d7b7ba' }, { name: 'muted red', hex: '#99666a' }, { name: 'dusk red', hex: '#5c3d40' }, { name: 'night red', hex: '#312122' }, { name: 'abyss red', hex: '#1b1213' },
    { name: 'mist orange', hex: '#d7c6b7' }, { name: 'muted orange', hex: '#997f66' }, { name: 'dusk orange', hex: '#5c4c3d' }, { name: 'night orange', hex: '#312921' }, { name: 'abyss orange', hex: '#1b1712' },
    { name: 'mist yellow', hex: '#d7ccb7' }, { name: 'muted yellow', hex: '#998766' }, { name: 'dusk yellow', hex: '#5c513d' }, { name: 'night yellow', hex: '#312b21' }, { name: 'abyss yellow', hex: '#1b1812' },
    { name: 'mist green', hex: '#c4d7b7' }, { name: 'muted green', hex: '#7b9966' }, { name: 'dusk green', hex: '#4a5c3d' }, { name: 'night green', hex: '#273121' }, { name: 'abyss green', hex: '#161b12' },
    { name: 'mist teal', hex: '#b7d3d7' }, { name: 'muted teal', hex: '#669399' }, { name: 'dusk teal', hex: '#3d585c' }, { name: 'night teal', hex: '#212f31' }, { name: 'abyss teal', hex: '#121a1b' },
    { name: 'mist blue', hex: '#b7c8d7' }, { name: 'muted blue', hex: '#668299' }, { name: 'dusk blue', hex: '#3d4e5c' }, { name: 'night blue', hex: '#212a31' }, { name: 'abyss blue', hex: '#12181b' },
    { name: 'mist purple', hex: '#cfb7d7' }, { name: 'muted purple', hex: '#8d6699' }, { name: 'dusk purple', hex: '#553d5c' }, { name: 'night purple', hex: '#2d2131' }, { name: 'abyss purple', hex: '#19121b' },
    { name: 'mist pink', hex: '#d7b7c9' }, { name: 'muted pink', hex: '#996683' }, { name: 'dusk pink', hex: '#5c3d4f' }, { name: 'night pink', hex: '#31212a' }, { name: 'abyss pink', hex: '#1b1218' },
  ],
  [
    { name: 'white', hex: '#ffffff' }, { name: 'pale grey', hex: '#e0e0e0' }, { name: 'light grey', hex: '#c0c0c0' }, { name: 'grey', hex: '#a0a0a0' }, { name: 'dim grey', hex: '#808080' },
    { name: 'smoke grey', hex: '#606060' }, { name: 'dark grey', hex: '#4e4e4e' }, { name: 'slate grey', hex: '#3a3a3a' }, { name: 'charcoal grey', hex: '#2c2c2c' }, { name: 'graphite grey', hex: '#242424' },
    { name: 'iron grey', hex: '#1e1e1e' }, { name: 'soot grey', hex: '#181818' }, { name: 'ink grey', hex: '#121212' }, { name: 'pitch grey', hex: '#0b0b0b' }, { name: 'black', hex: '#000000' },
  ],
]

/** Every preset, in show order. */
export const COLOR_PRESETS: readonly { name: string; hex: string }[] = COLOR_BLOCKS.flat()

/** A stored color's preset name; undefined for a color no preset holds. */
export function presetName(hex: string): string | undefined {
  return COLOR_PRESETS.find(one => one.hex === hex.toLowerCase())?.name
}

/** The own color of a pane row: the terminal's default, no deck value. */
export const TERMINAL_OWN = "Terminal's own"

/** What a color row shows: a picked color's swatch and name (its hex when no preset), or the theme key's own color (a chat key has none). */
export function colorShown(target: string, value: string): { swatch: string | undefined; text: string } {
  if (value !== '') return { swatch: value, text: presetName(value) ?? `${value} (deck)` }
  // An OSC row (the pane rows) left empty is the terminal's own colour, not a theme key.
  if (target.startsWith('osc')) return { swatch: undefined, text: TERMINAL_OWN }
  return { swatch: THEME_KEYS.includes(target) ? target : undefined, text: "Claude's" }
}

/** The theme file's text: the base, and each theme color that holds a value, in list order. */
export function themeText(list: DeckSetting[], values: DeckConfigValues): string {
  const theme = list.filter(entry => entry.applies === 'theme')
  const base = theme.find(entry => entry.target === 'base')
  const overrides = Object.fromEntries(
    theme.filter(entry => entry.type === 'color' && values[entry.key] !== '').map(entry => [entry.target, values[entry.key]]),
  )
  return `${JSON.stringify({ name: 'claude-deck', base: base === undefined ? undefined : values[base.key], overrides }, null, 2)}\n`
}

/**
 * What the switch does to the settings file's `theme` (`current`): On sets deck's theme and saves the
 * earlier one (`{}` when there was none), a theme the operator picked while On included; Off over
 * deck's theme puts back the saved one, or removes the key when none was saved, and forgets it.
 * Anything else changes nothing.
 */
export function decideTheme(
  enabled: boolean,
  current: unknown,
  saved: { theme?: unknown } | undefined,
): { set?: string; remove?: true; save?: { theme?: unknown }; forget?: true } {
  if (enabled) return current === THEME_REF ? {} : { set: THEME_REF, save: current === undefined ? {} : { theme: current } }
  if (current !== THEME_REF) return {}
  return typeof saved?.theme === 'string' ? { set: saved.theme, forget: true } : { remove: true, forget: true }
}

/**
 * The writes the switch makes, from the settings file's text and the saved file's text (`undefined`
 * when missing): the new settings text (every other key kept in place) and the new saved text, or an
 * error and no write.
 */
export function themeWrites(
  enabled: boolean,
  settingsText: string | undefined,
  savedText: string | undefined,
): { settings?: string; saved?: string; error?: string } {
  const current = parseObject(settingsText)
  if (current === undefined) return { error: 'the settings file is not a JSON object; nothing changed' }
  const saved = parseStored(savedText)
  // Writing over it would lose the operator's earlier theme.
  if (saved.warning !== '') return { error: 'theme-previous.json is not a JSON object; nothing changed' }
  const decision = decideTheme(enabled, current.theme, savedText === undefined ? undefined : saved.values)
  const change = decision.set !== undefined || decision.remove === true
  const settings = change ? mergeSetting(settingsText, 'theme', decision.set) : undefined
  // A file deck cannot write back (parseWritable): the earlier theme is neither saved over nor forgotten.
  if (change && settings === undefined) return { error: 'the settings file holds a value deck cannot write back; nothing changed' }
  const savedOut = decision.save ? `${JSON.stringify(decision.save)}\n` : decision.forget ? '{}\n' : undefined
  return { ...(settings === undefined ? {} : { settings }), ...(savedOut === undefined ? {} : { saved: savedOut }) }
}

/**
 * Writes the theme file when the switch is On (a color change shows through Claude Code's theme
 * watcher), then sets or puts back the `theme` key of ~/.claude/settings.json as themeWrites says, in
 * the settings queue. A settings or saved file that is no JSON object is an error; nothing is written.
 */
export async function applyTheme($: EngineInterface): Promise<void> {
  const claude = await claudeDir($)
  const values = (await read($, CONFIG)).values
  const enabled = values['colors.enabled'] === true
  const themes = `${claude}/themes`
  const dir = `${claude}/claude-deck`
  const savedPath = `${dir}/theme-previous.json`
  // ~/.claude/themes is there only on a machine that has a custom theme.
  const made = await runAtRoot($, ['mkdir', '-p', themes, dir])
  if (made.exitCode !== 0) throw new Error(`the theme: ${themes} or ${dir} could not be made: ${made.stderr.trim()}`)
  await inFileLock($, async mine => {
    let forget: string | undefined
    await writeSettings($, mine, async text => {
      const savedText = (await $.fs.exists(savedPath)) ? await $.fs.read(savedPath) : undefined
      const writes = themeWrites(enabled, text, savedText)
      if (writes.error !== undefined) throw new Error(`the theme: ${writes.error}`)
      if (enabled) await writeWhole($, `${themes}/claude-deck.json`, themeText(DECK_LIST, values), mine)
      // On keeps the earlier theme before the settings change; Off forgets it only after the change, so a
      // failed write never loses it. The /config theme row takes only the built-in themes (2.1.316
      // refuses custom:), so the theme goes into the settings file, as /theme does.
      if (enabled && writes.saved !== undefined) await writeWhole($, savedPath, writes.saved, mine)
      forget = enabled ? undefined : writes.saved
      return writes.settings
    })
    if (forget !== undefined) await writeWhole($, savedPath, forget, mine)
  })
}
