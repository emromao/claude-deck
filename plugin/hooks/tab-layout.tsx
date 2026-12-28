// The layout tab, with the Chat layout and Status bar rows (each opens its plugin's pane) and the rows
// of the prompt selection and the theme (the selection and colors sections have no tab button), and
// the color pickers the layout tab opens.
import type { EngineInterface } from 'claude-code'

import { ROW_NOTES } from './claude'
import { claudeDir, saveSetting, saveSettingChange } from './config'
import { actionCell } from './controls'
import { readLayers } from './forced'
import type { DeckLayers } from './forced'
import { fit, labelWidth, THEME_LABEL_MAX } from './grid'
import { logError } from './health-log'
import { keySetOf, keysOn, writeKeys } from './keybindings'
import { pressLeader } from './leader-apply'
import { DECK_LIST } from './list'
import { colorProblem, picking, pressThen, rowsOf, save, setPicking } from './panel-kit'
import type { DeckPanelRow, Kit } from './panel-kit'
import { installedPlugins, pluginFor, pluginSetOff } from './plugins'
import type { InstalledPlugin } from './plugins'
import { bump } from './redraw'
import { readOrNone } from './run'
import { DEFAULT_SELECTION, SELECTION_COLORS } from './selection'
import { drawClaudeRows, LAYOUT_PARTS } from './tab-claude'
import { COLOR_BLOCKS, COLOR_PRESETS, TERMINAL_OWN, THEME_REF, colorShown, presetName } from './theme'
import type { DeckSetting } from '../types'

// The selection part is no section button: the layout tab draws its rows above the theme's.
export const SELECTION_NOTE = 'Ctrl+C copy needs WezTerm set for these 6 colors, else Alt+C (Text editing keys On).'
export const KEYS_NOTE = "The key rows write keybindings.json."
// Every note below is one line within NOTE_MAX (grid.ts), the narrowest pane's row.
export const THEME_NOTE = `Sets ${THEME_REF} in new sessions; Off: the old theme. Colors show at once while on.`
// The rows that open another plugin's pane, by the plugin's name (its command's too).
const PLUGIN_ROWS = [
  { name: 'chat-layout', label: 'Chat layout' },
  { name: 'statusbar', label: 'Status bar' },
] as const
// Six cells fit the panel with short heads and clipped preset names; the picker keeps full names.
const PRESET_NAME = Math.max('#rrggbb'.length, ...COLOR_PRESETS.map(one => one.name.length))

// The colors tab's red row: the Text editing keys press's failure; '' after a good press.
let selectProblem = ''
// The layout tab's red rows, by plugin name: a plugin row press's failure; '' after a good press.
const pluginProblems: Record<string, string> = {}

/** Runs /<name>, which opens that plugin's settings pane; a failure toasts and logs. Returns undefined, or the error line. */
export async function openPluginPane($: EngineInterface, name: string): Promise<string | undefined> {
  try {
    await $.command.run({ command: name, args: '' })
    return undefined
  } catch (err) {
    const line = `could not open /${name}: ${err instanceof Error ? err.message : String(err)}`
    $.ui.toast(line)
    logError($, line)
    return line
  }
}

/** A plugin row's note: not installed or off (the contextmon row's lookup, tab-claude.tsx); undefined draws the button. */
export function pluginNote(plugins: readonly InstalledPlugin[], layers: DeckLayers | undefined, name: string): string | undefined {
  const plugin = pluginFor(plugins, `${name}@${name}`)
  return plugin === undefined ? `${name} is not installed` : pluginSetOff(plugin, layers) ? `${name} is off` : undefined
}

/** Writes or clears one keybindings row's key set. */
async function writeKeyRow($: EngineInterface, entry: DeckSetting, on: boolean): Promise<void> {
  if (entry.target === 'leader') return pressLeader($, on)
  const set = keySetOf(entry.target)
  // The stored value marks the row pressed: keysCheck judges a part of the set by it.
  let before: unknown
  await saveSettingChange($, entry.key, current => {
    before = current
    return on
  })
  // writeKeys writes the whole file or throws with nothing written, so the old mark comes back.
  await writeKeys($, set.keys, set.context, on).catch(async (err: unknown) => {
    await saveSetting($, entry.key, before)
    throw err
  })
}

/** One keybindings row's press, then a redraw; its failure shows in the colors tab's red row. */
function pressKeys($: EngineInterface, entry: DeckSetting, on: boolean): void {
  pressThen($, () => writeKeyRow($, entry, on), text => (selectProblem = text))
}

/** The All deck keys row's press: Selection, Key filter and every keybindings row (`entries`) all
 *  On or all Off, then a redraw. Every write runs; the failures show together in the red row. */
function pressAllKeys($: EngineInterface, entries: DeckSetting[], on: boolean): void {
  pressThen(
    $,
    async () => {
      const writes = [saveSetting($, 'select.enabled', on), saveSetting($, 'select.keyFilter', on), ...entries.map(entry => writeKeyRow($, entry, on))]
      const failed = (await Promise.allSettled(writes)).flatMap(one => (one.status === 'rejected' ? [one.reason instanceof Error ? one.reason.message : String(one.reason)] : []))
      if (failed.length > 0) throw new Error(failed.join('; '))
    },
    text => (selectProblem = text),
  )
}

// One label column for a part's rows, at most `max`: the item labels of an itemList count too.
const rowsWidth = (rows: DeckPanelRow[], max?: number): number =>
  labelWidth(
    rows.flatMap(one => [one.label, ...(DECK_LIST.find(entry => entry.key === one.key)?.items ?? []).map(item => item.label)]),
    max,
  )

/** The layout tab's rows. */
export async function drawLayout($: EngineInterface, kit: Kit): Promise<void> {
  const { Button, Text, body, config, gridRow, heading, problemRow, textCell, toggle, drawRows } = kit
  // The tab's own heading first: every tab opens with one (spec 3), notes and rows follow it.
  body.push(heading('head-layout', 'Layout'))
  // One grid for the whole tab: the layout's own rows, then the rows the colors tab held (the
  // prompt selection's rows over the theme's), all at one label column.
  const layoutRows = rowsOf(DECK_LIST, config.values, 'layout')
  const selectionRows = rowsOf(DECK_LIST, config.values, 'selection')
  const themeRows = rowsOf(DECK_LIST, config.values, 'colors')
  const width = Math.max(rowsWidth([...layoutRows, ...selectionRows, ...themeRows], THEME_LABEL_MAX), ...PLUGIN_ROWS.map(one => one.label.length))
  // The layout's own rows; an open picker hides them: it draws under its part's heading only.
  // Frame hold's engine comes through bin/claude: with the wrapper Off the row greys in place,
  // the value as text and the note in the hint's place, the way a locked row draws.
  const frameHold = config.values['plugins.launchWrapper'] === false ? layoutRows.find(one => one.key === 'layout.frameHold') : undefined
  if (picking === undefined) {
    // Read once per drawing, for the plugin rows and the claude rows.
    const [plugins, layers] = await Promise.all([
      claudeDir($)
        .then(dir => readOrNone($, `${dir}/plugins/installed_plugins.json`))
        .then(installedPlugins, () => []),
      readLayers($).catch(() => undefined),
    ])
    // The chat's and the status line's own rows live in their plugins: one row opens each one's pane.
    for (const { name, label } of PLUGIN_ROWS) {
      const problem = pluginProblems[name] ?? ''
      if (problem !== '') body.push(problemRow(`${name}-problem`, problem))
      const note = pluginNote(plugins, layers, name)
      const button = `open /${name} ›`
      const press = () => void openPluginPane($, name).then(line => {
        pluginProblems[name] = line ?? ''
        bump($, 'panel')
      })
      body.push(gridRow(name, label, width, note === undefined ? actionCell({ Button, Text }, `open-${name}`, button, button.length, press) : textCell('', width), note ?? `opens the /${name} pane`))
    }
    if (frameHold === undefined) drawRows(layoutRows, width)
    else {
      drawRows(layoutRows.slice(0, layoutRows.indexOf(frameHold)), width)
      body.push(gridRow(frameHold.key, frameHold.label, width, textCell(frameHold.shown, width), ROW_NOTES.noWrapper))
      drawRows(layoutRows.slice(layoutRows.indexOf(frameHold) + 1), width)
    }
    // The Prose width row (the claude section's Reply text part, its heading from the claude
    // rows' own drawing) after deck's own layout rows, on the tab's one grid: Claude Code
    // wraps its prose at it, and the chat-layout plugin's reply and summary rows follow. A failed claude read
    // must not take the tab's own rows down: they draw alone, with the error (the economy
    // tab's catch).
    const beforeReply = body.length
    await drawClaudeRows($, kit, DECK_LIST.filter(one => one.section === 'claude' && LAYOUT_PARTS.includes(one.part ?? '')), undefined, width, layers).catch((err: unknown) => {
      body.length = beforeReply
      body.push(problemRow('reply-claude-problem', `Claude's settings rows: ${err}`))
    })
  }
  // The keybindings rows read <claude dir>/keybindings.json on every drawing, the way the
  // claude tab reads settings.json; a read that fails counts as Off.
  const keysText = await claudeDir($)
    .then(dir => $.fs.exists(`${dir}/keybindings.json`).then(there => (there ? $.fs.read(`${dir}/keybindings.json`) : undefined)))
    .catch(() => undefined)
  // An open picker shows under its own part's heading only.
  const pickingSelection = picking === 'select.color'
  if (picking === undefined || pickingSelection) body.push(heading('head-selection', 'Prompt selection'))
  // Under its heading only: the theme picker hides the Prompt selection part.
  if (selectProblem !== '' && (picking === undefined || pickingSelection)) body.push(problemRow('select-problem', selectProblem))
  if (picking === undefined) {
    // The keybindings rows are drawn here, their value the file's, not deck's config's: one row
    // per key set, the Text editing keys first, in list order.
    const keyEntries = DECK_LIST.filter(one => one.section === 'selection' && one.applies === 'keybindings')
    const keyLive = keyEntries.map(keyEntry => {
      const set = keySetOf(keyEntry.target)
      return keysOn(keysText, set.keys, set.context)
    })
    // One switch over every deck key feature: On only while every one is on, so a part left Off shows; Off leaves Claude's stock chat box.
    const allLive = config.values['select.enabled'] === true && config.values['select.keyFilter'] === true && keyLive.every(Boolean)
    body.push(gridRow('select.allKeys', 'All deck keys', width, toggle('set-select.allKeys', allLive, () => pressAllKeys($, keyEntries, !allLive)), 'Off: stock chat box'))
    drawRows(selectionRows.filter(row => !keyEntries.some(entry => entry.key === row.key)), width)
    keyEntries.forEach((keyEntry, i) => {
      const live = keyLive[i]!
      body.push(gridRow(keyEntry.key, keyEntry.label, width, toggle(`set-${keyEntry.key}`, live, () => pressKeys($, keyEntry, !live)), keyEntry.hint ?? ''))
    })
    body.push(
      <Text key="selection-note" dimColor wrap="truncate-end">
        {SELECTION_NOTE}
      </Text>,
      <Text key="keys-note" dimColor wrap="truncate-end">
        {KEYS_NOTE}
      </Text>,
    )
  }
  if (!pickingSelection) {
    body.push(heading('head-theme', 'Theme'))
    body.push(
      <Text key="theme-note" dimColor wrap="truncate-end">
        {THEME_NOTE}
      </Text>,
    )
    if (colorProblem !== '') body.push(problemRow('color-problem', colorProblem))
    if (picking === undefined) {
      drawRows(themeRows.filter(row => row.type !== 'color'), width)
      body.push(heading('head-theme-items', 'Items'))
      drawRows(themeRows.filter(row => row.type === 'color'), width)
    }
  }
}

/** The open picker, drawn after the tab's rows: the highlight's palette or a theme color's (the layout tab). */
export function drawPicker($: EngineInterface, kit: Kit, chosen: string): void {
  const { Box, Button, Text, body, config } = kit
  if (chosen === 'layout' && picking === 'select.color') {
    // The highlight picker: the fixed palette alone — wezterm.lua's Ctrl+C copy check matches
    // only these — in rows of 3, with Back. No Claude's own, no custom text.
    const hex = String(config.values['select.color'] ?? DEFAULT_SELECTION)
    const picked = SELECTION_COLORS.find(one => one.hex === hex)
    body.push(
      <Box key="picking" flexDirection="row">
        <Text>Selected text </Text>
        <Text color={hex}>██</Text>
        <Text>{` ${picked?.name ?? hex}`}</Text>
      </Box>,
    )
    const nameWidth = labelWidth(SELECTION_COLORS.map(one => one.name))
    for (let at = 0; at < SELECTION_COLORS.length; at += 3) {
      body.push(
        <Box key={`pick-${at}`} flexDirection="row" gap={1}>
          {SELECTION_COLORS.slice(at, at + 3).map(one => (
            <Button
              key={`pick-${one.name}`}
              onPress={() => {
                save($, 'select.color', one.hex)
                bump($, 'panel')
              }}
            >
              {one.hex === hex ? '✓' : ' '}
              <Text color={one.hex}>██</Text> {fit(one.name, nameWidth)}
            </Button>
          ))}
        </Box>,
      )
    }
    body.push(
      <Button
        key="pick-back"
        label="Back"
        onPress={() => {
          setPicking(undefined)
          bump($, 'panel')
        }}
      />,
    )
  } else if (chosen === 'layout' && picking !== undefined) {
    // The picker: the current color, the presets in their blocks, the own color (Claude's) and Back.
    const picked = picking
    const entry = DECK_LIST.find(one => one.key === picked)!
    const own = entry.target?.startsWith('osc') ? TERMINAL_OWN : "Claude's own"
    const value = String(config.values[picked] ?? '')
    const shown = colorShown(entry.target ?? '', value)
    // '' is the own color: deck's file stores it as ''.
    // A pick keeps the picker open, so the operator can try another color; Back closes it.
    const put = (color: string): void => save($, picked, color)
    body.push(
      <Box key="picking" flexDirection="row">
        <Text>{`${entry.label} `}</Text>
        {shown.swatch === undefined ? null : <Text color={shown.swatch}>██</Text>}
        <Text>{` ${shown.text}`}</Text>
      </Box>,
      <Text key="picking-gap"> </Text>,
    )
    // 5 plain Buttons a row (a bracketed one leaves 10 letters a name), an empty line between blocks.
    // The name's own colour keeps the plain Button's inverse hover visible.
    // ✓ before the swatch marks the current color; a pick moves it, as the pick redraws the picker.
    const current = shown.swatch?.toLowerCase()
    let at = 0
    COLOR_BLOCKS.forEach((block, n) => {
      if (n > 0) body.push(<Text key={`preset-gap-${n}`}> </Text>)
      for (let row = 0; row < block.length; row += 5, at += 5) {
        body.push(
          <Box key={`preset-${at}`} flexDirection="row" gap={1}>
            {block.slice(row, row + 5).map(one => (
              <Button
                key={`preset-${one.name}`}
                plain
                onPress={() => {
                  put(one.hex)
                  bump($, 'panel')
                }}
              >
                <Text color="text">{one.hex === current ? '✓' : ' '}</Text>
                <Text color={one.hex}>██</Text>
                <Text color="text">{fit(` ${one.name}`, PRESET_NAME + 1)}</Text>
              </Button>
            ))}
          </Box>,
        )
      }
    })
    body.push(
      <Button
        key="pick-own"
        label={own}
        onPress={() => {
          put('')
          bump($, 'panel')
        }}
      />,
    )
    body.push(
      <Button
        key="pick-back"
        label="Back"
        onPress={() => {
          setPicking(undefined)
          bump($, 'panel')
        }}
      />,
    )
  }
}
