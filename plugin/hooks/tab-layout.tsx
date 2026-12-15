// The layout tab, with the rows of the prompt selection and the theme (the selection and colors
// sections have no tab button), the metrics bar and bottom bar tabs (the loop over their list
// entries; the bottom bar previews the line with the script itself), and the color pickers the
// layout tab open.
import type { EngineInterface, RenderInput } from 'claude-code'

import { ROW_NOTES } from './claude'
import { claudeDir, saveSetting } from './config'
import { readManaged } from './forced'
import { firstLine, fit, labelWidth, THEME_LABEL_MAX } from './grid'
import { keySetOf, keysOn, writeKeys } from './keybindings'
import { pressLeader } from './leader-apply'
import { DECK_LIST } from './list'
import { colorProblem, picking, pressThen, rowsOf, save, setPicking } from './panel-kit'
import type { DeckPanelRow, Kit } from './panel-kit'
import { bump } from './redraw'
import { runAtRoot } from './run'
import { DEFAULT_SELECTION, SELECTION_COLORS } from './selection'
import { layoutText, managedStatusLine, previewInput, stripAnsi } from './statusline'
import { drawClaudeRows, LAYOUT_PARTS } from './tab-claude'
import { COLOR_BLOCKS, COLOR_PRESETS, TERMINAL_OWN, THEME_REF, colorShown, presetName } from './theme'
import type { DeckSetting } from '../types'

// The sections the loop over the list's entries draws by type; any other section draws its own
// rows (the layout tab draws its rows itself, before the colors rows it holds).
const GENERIC_SECTIONS: readonly string[] = ['metrics', 'status']

// The selection part is no section button: the layout tab draws its rows above the theme's.
export const SELECTION_NOTE = 'Ctrl+C copy needs WezTerm set for these 6 colors, else Alt+C (Text editing keys On).'
export const KEYS_NOTE = "The key rows write keybindings.json."
// Every note below is one line within NOTE_MAX (grid.ts), the narrowest pane's row.
export const MANAGED_NOTE = `Managed settings set a statusLine: deck's shows once it goes.`
export const THEME_NOTE = `Sets ${THEME_REF} in new sessions; Off: the old theme. Colors show at once while on.`
export const CHAT_NOTE = 'Empty: as drawn now; a tool takes Tools. Normal User fills need Theme by deck.'
// The colors section's part the Chat boxes table draws (chat-colors.ts); its other rows are the Items list.
const CHAT_PART = 'Chat boxes'
// Six cells fit the panel with short heads and clipped preset names; the picker keeps full names.
const PRESET_NAME = Math.max('#rrggbb'.length, ...COLOR_PRESETS.map(one => one.name.length))
const CHAT_CELL = 10

// The colors tab's red row: the Text editing keys press's failure; '' after a good press.
let selectProblem = ''

// The status section's preview: the line's text as last drawn and the key (the layout text plus the
// width) it ran for; an old text stays up while a run for a new key is on the way.
let preview: { key: string; text: string } | undefined

/** Writes or clears one keybindings row's key set. */
function writeKeyRow($: EngineInterface, entry: DeckSetting, on: boolean): Promise<unknown> {
  const set = keySetOf(entry.target)
  // The stored value marks the row pressed: keysCheck judges a part of the set by it.
  return entry.target === 'leader' ? pressLeader($, on) : saveSetting($, entry.key, on).then(() => writeKeys($, set.keys, set.context, on))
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

/**
 * Runs the status line script once for the preview row, the preview facts on its stdin, and keeps
 * the answer; the pane shows `(none: …)` for a run that failed.
 */
function startPreview($: EngineInterface, key: string, layout: string, width: number): void {
  preview = { key, text: preview?.text ?? '' }
  void (async () => {
    const [usage, model, version, id, cwd, home, path, config] = await Promise.all([
      $.session.usage(),
      $.session.model(),
      $.session.version(),
      $.session.id(),
      $.session.cwd(),
      $.env.get('HOME'),
      $.env.get('PATH'),
      $.env.get('CLAUDE_CONFIG_DIR'),
    ])
    return runAtRoot($, ['bash', `${$.plugin.root}/statusline/statusline.sh`], {
      stdin: previewInput({
        sessionId: id,
        cwd,
        model,
        version: version.version,
        usedTokens: usage.context.tokens ?? 0,
        // The usage figures carry no output tokens; the preview's totals are not this session's anyway.
        outputTokens: 0,
        window: usage.context.window,
        cost: usage.cost?.usd ?? 0,
      }),
      env: { HOME: home ?? '', PATH: path ?? '', COLUMNS: String(width), DECK_PREVIEW: '1', ...(config ? { CLAUDE_CONFIG_DIR: config } : {}) },
    })
  })()
    .then(run => {
      // The script exits 0 without stderr in a normal run; anything else is a failed preview.
      const why = firstLine(run.stderr) || (run.exitCode !== 0 ? `exit code ${run.exitCode}` : '')
      if (why !== '') throw new Error(why)
      if (preview?.key === key) preview = { key, text: stripAnsi(run.stdout).replace(/\n+$/, '') }
      bump($, 'panel')
    })
    .catch((err: unknown) => {
      if (preview?.key === key) preview = { key, text: `(none: ${firstLine(err instanceof Error ? err.message : String(err))})` }
      bump($, 'panel')
    })
}

// One label column for a part's rows, at most `max`: the item labels of an itemList count too.
const rowsWidth = (rows: DeckPanelRow[], max?: number): number =>
  labelWidth(
    rows.flatMap(one => [one.label, ...(DECK_LIST.find(entry => entry.key === one.key)?.items ?? []).map(item => item.label)]),
    max,
  )

/** The layout, metrics bar and bottom bar tabs' rows (`chosen`, one of them); the bottom bar's preview runs at the pane `e`'s width. */
export async function drawLayout($: EngineInterface, kit: Kit, chosen: string, e: RenderInput<'Pane'>): Promise<void> {
  const { Box, Button, Text, body, config, gridRow, heading, problemRow, textCell, toggle, drawRows } = kit
  // The tab's own heading first: every tab opens with one (spec 3), notes and rows follow it.
  if (chosen === 'layout') body.push(heading('head-layout', 'Layout'))
  if (chosen === 'metrics') body.push(heading('head-metrics', 'Metrics bar'))
  if (chosen === 'status') body.push(heading('head-status', 'Bottom bar'))
  if (chosen === 'status') {
    const managed = await readManaged($)
    if (managedStatusLine(managed)) body.push(
      <Text key="managed" dimColor wrap="truncate-end">
        {MANAGED_NOTE}
      </Text>,
    )
    const width = e.viewport?.columns ?? 100
    const layout = layoutText(config.values)
    const key = `${layout}|${width}`
    if (preview?.key !== key) startPreview($, key, layout, width)
    // The line as the script draws it at the pane's width: the pane cuts what passes its edge.
    body.push(
      <Text key="preview" wrap="truncate-end">
        {`Preview: ${preview?.text ?? ''}`}
      </Text>,
    )
  }
  if (chosen === 'layout') {
    // One grid for the whole tab: the layout's own rows, then the rows the colors tab held (the
    // prompt selection's rows over the theme's), all at one label column.
    const layoutRows = rowsOf(DECK_LIST, config.values, chosen)
    const selectionRows = rowsOf(DECK_LIST, config.values, 'selection')
    // The Chat boxes part: its switches (Contrast lift, Mono) over the table of its color cells.
    const chatPart = DECK_LIST.filter(one => one.part === CHAT_PART)
    const chatEntries = chatPart.filter(one => one.type === 'color')
    const colorRows = rowsOf(DECK_LIST, config.values, 'colors')
    const themeRows = colorRows.filter(row => !chatPart.some(one => one.key === row.key))
    const chatSwitches = colorRows.filter(row => row.type === 'bool' && chatPart.some(one => one.key === row.key))
    const width = rowsWidth([...layoutRows, ...selectionRows, ...themeRows, ...chatSwitches], THEME_LABEL_MAX)
    // The layout's own rows; an open picker hides them: it draws under its part's heading only.
    // Frame hold's engine comes through bin/claude: with the wrapper Off the row greys in place,
    // the value as text and the note in the hint's place, the way a locked row draws.
    const frameHold = config.values['plugins.launchWrapper'] === false ? layoutRows.find(one => one.key === 'layout.frameHold') : undefined
    if (picking === undefined) {
      if (frameHold === undefined) drawRows(layoutRows, width)
      else {
        drawRows(layoutRows.slice(0, layoutRows.indexOf(frameHold)), width)
        body.push(gridRow(frameHold.key, frameHold.label, width, textCell(frameHold.shown, width), ROW_NOTES.noWrapper))
        drawRows(layoutRows.slice(layoutRows.indexOf(frameHold) + 1), width)
      }
      // The Prose width row (the claude section's Reply text part, its heading from the claude
      // rows' own drawing) after the code box's width rows, on the tab's one grid: Claude Code
      // wraps its prose at it, and deck's reply and summary rows follow. A failed claude read
      // must not take the tab's own rows down: they draw alone, with the error (the economy
      // tab's catch).
      const beforeReply = body.length
      await drawClaudeRows($, kit, DECK_LIST.filter(one => one.section === 'claude' && LAYOUT_PARTS.includes(one.part ?? '')), undefined, width).catch((err: unknown) => {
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
        // One row per chat item (`chat.<item>.<cell>`), its label before " · ", a cell per column after it.
        body.push(heading('head-chat', CHAT_PART))
        body.push(
          <Text key="chat-note" dimColor wrap="truncate-end">
            {CHAT_NOTE}
          </Text>,
        )
        drawRows(chatSwitches, width)
        const items = [...new Set(chatEntries.map(one => one.key.split('.')[1]!))]
        const chatEntriesOf = (item: string) => chatEntries.filter(one => one.key.split('.')[1] === item)
        const heads = chatEntriesOf(items[0]!).map(one => one.label.split(' · ')[1] ?? '')
        const shortHeads = ['Text', 'Text hover', 'Background', 'BG hover', 'Text faded', 'BG faded']
        const columns = heads.map(() => CHAT_CELL)
        body.push(
          <Box key="chat-head" flexDirection="row" gap={1}>
            <Text>{fit('', width)}</Text>
            {heads.map((head, i) => (
              <Text key={`chat-head-${i}`}>{fit(shortHeads[i]!, columns[i]!)}</Text>
            ))}
          </Box>,
        )
        for (const item of items) {
          const cells = chatEntriesOf(item)
          body.push(
            <Box key={`chat-row-${item}`} flexDirection="row" gap={1}>
              <Text>{fit(cells[0]!.label.split(' · ')[0]!, width)}</Text>
              {heads.map((head, i) => {
                // A row with fewer cells (Code box: a background only) leaves the other columns blank.
                const one = cells.find(cell => cell.label.split(' · ')[1] === head)
                if (one === undefined) return <Text key={`chat-blank-${item}-${i}`}>{fit('', columns[i]!)}</Text>
                const value = String(config.values[one.key] ?? '')
                const room = columns[i]!
                // The name's own colour keeps the plain Button's inverse hover visible (see chat-view in panel.tsx).
                return (
                  <Button
                    key={`color-${one.key}`}
                    plain
                    onPress={() => {
                      setPicking(one.key)
                      bump($, 'panel')
                    }}
                  >
                    {value === '' ? null : <Text color={value}>██</Text>}
                    <Text color="text">{value === '' ? fit('default', room) : fit(` ${presetName(value) ?? value}`, room - 2)}</Text>
                  </Button>
                )
              })}
            </Box>,
          )
        }
        body.push(heading('head-theme-items', 'Items'))
        drawRows(themeRows.filter(row => row.type === 'color'), width)
      }
    }
  }
  const genericRows = GENERIC_SECTIONS.includes(chosen) ? rowsOf(DECK_LIST, config.values, chosen) : []
  if (genericRows.length > 0) drawRows(genericRows, rowsWidth(genericRows))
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
    // The picker: the current color, the presets in their blocks, the own color (Claude's, Default for a bare Chat boxes cell) and Back.
    const picked = picking
    const entry = DECK_LIST.find(one => one.key === picked)!
    // A Chat boxes cell with no theme key: empty is no color of its own, the chat as drawn without it.
    const bare = entry.part === CHAT_PART && entry.target === undefined
    const own = entry.target?.startsWith('osc') ? TERMINAL_OWN : bare ? 'Default' : "Claude's own"
    const value = String(config.values[picked] ?? '')
    const shown = bare && value === '' ? { swatch: undefined, text: 'no color' } : colorShown(entry.target ?? '', value)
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
    // The name's own colour keeps the plain Button's inverse hover visible (see chat-view in panel.tsx).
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
