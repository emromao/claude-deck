// The panel's row kit: makeKit builds it once per drawing of the pane (panel.tsx) from the resolved
// elements, the body every row goes into, the config and whether the tab has row explanations
// (info.ts). Every tab file (tab-*.tsx) draws with its helpers: one grid row (grid.ts) with an ⓘ
// column only on tabs with explanations, a heading band, a red problem row, the ⋯ detail
// buttons, the control cells (controls.tsx) bound to the drawing's elements, an open list's option
// rows and the loop that draws a section's list entries by type (drawRows). The state more than one
// file sets lives here too, with its setters (a module cannot assign another's binding): the open
// value field, the one open option list, the colors picker's key and the colors section's red row.
import type { EngineInterface, RenderInput, RenderNode } from 'claude-code'

import { saveSetting } from './config'
import { actionCell, fieldCell, pickCell, toggleCell } from './controls'
import { infoDetail } from './detail'
import type { Detail } from './detail'
import { investigate, openDetail } from './detail-pane'
import { cut, fit, NOTE_MAX, ownWidth, PANEL_COLUMNS } from './grid'
import { logError } from './health-log'
import { ROW_INFO } from './info'
import { fixRow, ROW_KEY } from './keepalive-row'
import type { RowTtl } from './keepalive-row'
import { DECK_LIST } from './list'
import { drawKeepaliveRow } from './panel-keepalive'
import { bump } from './redraw'
import { DEFAULT_SELECTION, SELECTION_COLORS } from './selection'
import { applyTheme, colorShown } from './theme'
import { textWidth } from './width'
import type { DeckConfigState, DeckConfigValues, DeckItem, DeckSetting } from '../types'

// A part's heading band (Compaction, Theme, ...): darker than the panel's own grey, so the parts
// stand apart; its text set light, so it reads in a light theme too.
export const HEADING_BG = '#161616'
export const HEADING_FG = '#e8e8e8'

// The colors section's red row: the theme's failure; '' after a good save.
export let colorProblem = ''
// The tab's red row for any other setting's failed save (a busy settings lock, a full disk); '' after a good one.
export let saveProblem = ''

// The one open option list: the key of the choice row whose list draws under it; undefined: none.
// A tab press closes it (panel.tsx), so a list never shows on another tab.
export let openList: string | undefined
/** Opens `key`'s list (the open one, if any, closes), or closes it when it is the open one. */
export function toggleList(key: string): void {
  openList = openList === key ? undefined : key
}
/** Closes the open list. */
export function closeList(): void {
  openList = undefined
}

/** A list's options for `values`, ● on `current`; `shown` names a value as its option row reads. */
export function marked(values: readonly string[], current: string, shown: (value: string) => string = one => one): { value: string; label: string }[] {
  return values.map(value => ({ value, label: `${value === current ? '●' : ' '} ${shown(value)}` }))
}

// terminals that draw them double-width (East Asian Ambiguous); one cell each, so no width moves. The code
// box's 📋 is two cells wide, so it maps to `# ` and keeps its column's 2 either way.
const ASCII: Readonly<Record<string, string>> = {
  '│': '|', '├': '+', '└': '`', '┬': '+', '─': '-', '▼': 'v', '►': '>', '●': '*', '┆': ':', '⧉': '#',
  '▾': 'v', '…': '~', 'ⓘ': 'i', '↑': '^', '↓': 'v', '█': '#', '⋯': '+', '·': '.', '△': '^', '▀': '-', '▄': '_',
  '📋': '# ',
}

/** `text` with each timeline, fold, copy and panel glyph (│ ├ └ ┬ ─ ▼ ► ● ┆ ⧉ 📋 ▾ … ⓘ ↑ ↓ █ ⋯ · △ ▀ ▄) as its ASCII character; other text stays. */
export function asciiGlyphs(text: string): string {
  return text.replace(/[│├└┬─▼►●┆⧉📋▾…ⓘ↑↓█⋯·△▀▄]/gu, glyph => ASCII[glyph]!)
}

/** `node` with every text child and Button label as asciiGlyphs gives it: the panel under ASCII lines.
 *  The glyphs map one cell to one cell, so every width the kit measured holds. */
export function asciiTree<T>(node: T): T {
  if (typeof node === 'string') return asciiGlyphs(node) as T
  if (Array.isArray(node)) return node.map(asciiTree) as T
  if (typeof node !== 'object' || node === null) return node
  const { props, children } = node as { props?: Record<string, unknown>; children?: unknown }
  return {
    ...node,
    ...(children === undefined ? {} : { children: asciiTree(children) }),
    ...(typeof props?.label === 'string' ? { props: { ...props, label: asciiGlyphs(props.label) } } : {}),
  }
}

// A node's width on one line, as the terminal lays it out: a Button `[ <label> ]` (its children in
// place of the label when it has any), a Box's or Text's children side by side, a Box's gap between them.
function cellsOf(node: unknown): number {
  if (typeof node === 'string' || typeof node === 'number') return textWidth(String(node))
  if (Array.isArray(node)) return node.reduce((sum: number, one) => sum + cellsOf(one), 0)
  if (typeof node !== 'object' || node === null) return 0
  const { type, props, children } = node as { type?: string; props?: Record<string, unknown>; children?: unknown[] }
  const inner = (children ?? []).flat(Infinity).filter(one => one !== null && one !== undefined && one !== false)
  if (type === 'Button') return (props?.plain === true ? 0 : 4) + (inner.length === 0 ? textWidth(String(props?.label ?? '')) : cellsOf(inner))
  return cellsOf(inner) + (type === 'Box' ? Number(props?.gap ?? 0) * Math.max(0, inner.length - 1) : 0)
}

// The colors section's picker: the setting key whose color is being picked; undefined shows the rows.
export let picking: string | undefined
/** Opens the picker for a setting key, or shows the rows again (undefined). */
export function setPicking(key: string | undefined): void {
  picking = key
}

// Claude empties an Input on Enter and takes a drawn value only when it changes, so a field saved
// with the value it already showed stayed empty, and the next Enter submitted '' (which removes
// the value). Each submit gives the field a new key: the fresh element holds the drawn value.
const submits = new Map<string, number>()
export const inputKey = (key: string): string => `${key}#${submits.get(key) ?? 0}`
export const submitted = (key: string): void => void submits.set(key, (submits.get(key) ?? 0) + 1)
// The value field open for typing; every other one draws as a button with its value. Enter or a
// click on the button opens it; Enter in the field saves and closes it, so the saved value shows
// plainly (an open field's "⏎ submit" read as unsaved). Opening the panel closes it.
export let editing: string | undefined
/** Sets the open value field (undefined: none), without the focus move openField and closeField make. */
export function setEditing(key: string | undefined): void {
  editing = key
}

// The pane as openPanel opens it, asking for the grid's width (a narrow terminal gives less); asking
// again takes the keys back (granted only over an empty prompt).
export const PANE = { id: 'deck', title: 'deck', focus: true, closeOnEscape: true, holdToasts: true, columns: PANEL_COLUMNS } as const
// The focus follows: into the field it opens (a click leaves it on the button it replaces), back
// to the value after a save, so Enter opens it again. A click presses a button without giving the
// pane the keys, so a refused move asks for them once and tries again; refused again, the open
// field takes them on a click, as before.
export async function openField($: EngineInterface, key: string): Promise<void> {
  editing = key
  bump($, 'panel')
  const field = { requestId: 'deck', key: inputKey(`set-${key}`) }
  const moved = await $.ui.focus(field).catch(() => ({ deny: 'failed' }))
  if (moved.deny === undefined) return
  await $.ui.open(PANE).catch(() => undefined)
  await $.ui.focus(field).catch(() => undefined)
}
export function closeField($: EngineInterface, key: string): void {
  editing = undefined
  bump($, 'panel')
  void $.ui.focus({ requestId: 'deck', key: `edit-${key}` }).catch(() => undefined)
}

/** One row of the pane for a setting: its key, label, type and value as the row shows it. */
export type DeckPanelRow = { key: string; label: string; type: DeckSetting['type']; shown: string }

/** A keepalive row's ttl from its settings key. */
const ttlOf = (key: string): RowTtl => (key === ROW_KEY.OneHour ? 'OneHour' : 'FiveMin')

/** One pane row per entry of `section`, in list order: On/Off, the value, or `<n> shown`. A
 *  keepalive row reads `On/Off · profile` (the drawn row's switch and dropdown in words). */
export function rowsOf(list: DeckSetting[], values: DeckConfigValues, section: string): DeckPanelRow[] {
  return list
    .filter(entry => entry.section === section)
    .map(entry => {
      const alive = entry.type === 'keepalive' ? fixRow(ttlOf(entry.key), values[entry.key]) : undefined
      return {
        key: entry.key,
        label: entry.label,
        type: entry.type,
        shown:
          entry.type === 'bool'
            ? values[entry.key] === true
              ? 'On'
              : 'Off'
            : alive !== undefined
              ? `${alive.on ? 'On' : 'Off'} · ${alive.profile}`
              : entry.type === 'itemList'
                ? `${((values[entry.key] as DeckItem[] | undefined) ?? []).filter(item => item.shown).length} shown`
                : String(values[entry.key]),
      }
    })
}

/** A deck text or number field's submitted text as its stored value: an empty number field, or one that holds no whole number (claude.ts numberInput's digits rule) and is not the row's `word` (any case), removes the key (undefined), never 0 or NaN. */
export function fieldValue(type: DeckSetting['type'], text: string, word?: string): unknown {
  if (type !== 'number') return text
  if (word !== undefined && text.trim().toLowerCase() === word) return word
  return /^[0-9]+$/.test(text.trim()) ? Number(text) : undefined
}

/** `order` with `key` one position along `delta`; unchanged at either end, or for an unknown key. */
export function moveItem(order: string[], key: string, delta: -1 | 1): string[] {
  const from = order.indexOf(key)
  const to = from + delta
  if (from < 0 || to < 0 || to >= order.length) return order
  const moved = [...order]
  moved.splice(to, 0, moved.splice(from, 1)[0]!)
  return moved
}

/** The items in the order moveItem gives: the same items, one position along. */
function shifted(items: DeckItem[], key: string, delta: -1 | 1): DeckItem[] {
  return moveItem(items.map(one => one.key), key, delta).map(one => items.find(item => item.key === one)!)
}

/** Saves one setting; a failed save is said in the log and in a red row: the colors section's for a
 *  colors.* one or a theme-bound cell (the User message's Background cells), which also applies the
 *  theme, else the tab's (saveProblem); the pane's warning row shows the file's problem. */
export function save($: EngineInterface, key: string, value: unknown): void {
  const colors = key.startsWith('colors.') || DECK_LIST.some(entry => entry.key === key && entry.applies === 'theme')
  if (colors) colorProblem = ''
  else if (saveProblem !== '') {
    saveProblem = ''
    bump($, 'panel')
  }
  saveSetting($, key, value)
    .then(() => (colors ? applyTheme($) : undefined))
    .catch((err: unknown) => {
      logError($, `deck: the setting ${key}: ${err}`)
      const text = err instanceof Error ? err.message : String(err)
      if (colors) colorProblem = text
      else saveProblem = text
      bump($, 'panel')
    })
}

/** Runs a tab's write, then redraws: `setProblem` gets '' after a good write, the error's text after a failed one (the tab's red row). */
export function pressThen($: EngineInterface, write: () => Promise<unknown>, setProblem: (text: string) => void): void {
  write()
    .then(
      () => setProblem(''),
      (err: unknown) => setProblem(err instanceof Error ? err.message : String(err)),
    )
    .finally(() => bump($, 'panel'))
}

// A color button's text after its swatch (none: no swatch), so swatch and text are `ctrl` wide together.
export const swatchText = (shown: { swatch: string | undefined; text: string }, ctrl: number): string =>
  shown.swatch === undefined ? fit(shown.text, ctrl) : ` ${fit(shown.text, ctrl - 3)}`

/**
 * The kit for one drawing of the pane `e`: the resolved elements (Input only on a surface that has
 * one), the body every row goes into, the config, and the row helpers, which push to that body.
 */
export function makeKit($: EngineInterface, e: RenderInput<'Pane'>, config: DeckConfigState, body: RenderNode[], infoColumn: boolean) {
  const els = $.ui.resolve(e)
  const { Box, Button, Text } = els
  const Input = 'Input' in els ? els.Input : undefined
  const heading = (key: string, text: string): RenderNode => (
    <Box key={key} width="100%" backgroundColor={HEADING_BG}>
      <Text bold color={HEADING_FG}>
        {text}
      </Text>
    </Box>
  )
  // One blank row, before a heading that is not the tab's first (a space: an empty Text draws no row).
  const spacer = (key: string): RenderNode => (
    <Box key={key}>
      <Text> </Text>
    </Box>
  )
  // A red problem row (the file's warning, a failed write): its error text cut to one line.
  const problemRow = (key: string, text: string): RenderNode => (
    <Text key={key} color="red" wrap="truncate-end">
      {cut(text, NOTE_MAX)}
    </Text>
  )
  // The ⓘ column's cell width, the ⓘ button's own (cellsOf): a row without an explanation leaves
  // blank cells of that width, so the column is fixed (spec B1) and every control keeps one x.
  const infoWidth = cellsOf(<Button key="deck-info-width" label="ⓘ" plain onPress={() => {}} />)
  // One grid row: the label cut or padded to `width`, one space, the ⓘ column when the tab has
  // explanations, the control, then the dim hint
  // ('' none) cut to what the pane leaves after the control, so every control starts at one x on
  // every row of a tab and the row is one line (grid.ts). A `mark` (a restart the row waits for)
  // takes the hint's place: a yellow ! and the dim mark, as wide.
  // A `shade` paints the row and sets the label's colour on it (a script suggestion's net saving).
  const gridRow = (key: string, label: string, width: number, control: RenderNode, hint: string, mark?: string, shade?: { bg: string; fg: string }): RenderNode => {
    // The pane's columns after the label column, its space, the ⓘ column (its cell and the space)
    // when the tab has explanations, the control and the hint's space.
    const left = PANEL_COLUMNS - width - 1 - (infoColumn ? infoWidth + 1 : 0) - cellsOf(control) - 1
    return (
      <Box key={key} flexDirection="row" backgroundColor={shade?.bg}>
        {/* No shrink: a pane narrower than the grid cuts the hint, never moves a column. */}
        <Box flexShrink={0}>
          <Text color={shade?.fg}>{`${fit(label, width)} `}</Text>
        </Box>
        {infoColumn ? (
          <Box flexShrink={0}>
            {ROW_INFO[key] !== undefined ? opens(`${key}-info`, 'ⓘ', () => infoDetail(key, label), true) : <Text>{' '.repeat(infoWidth)}</Text>}
            <Text> </Text>
          </Box>
        ) : null}
        <Box flexShrink={0}>{control}</Box>
        {mark !== undefined ? (
          <Text wrap="truncate-end">
            {' '}
            <Text color="yellow">!</Text>
            <Text dimColor>{` ${cut(mark, left - 2)}`}</Text>
          </Text>
        ) : hint === '' ? null : (
          <Text dimColor wrap="truncate-end">{` ${cut(hint, left)}`}</Text>
        )}
      </Box>
    )
  }
  // A control's own width (ownWidth) in a row whose label column is `width`: at most what the pane
  // leaves after that column, its space and the ⓘ column when this tab has one.
  const own = (shown: string, mark: '' | '▾' | '✎', width: number): number => ownWidth(shown, mark, PANEL_COLUMNS - width - 1 - (infoColumn ? infoWidth + 1 : 0))
  // A value shown as text in the control column: as wide as a button of its text there, `[ <label> ]`.
  const textCell = (text: string, width: number): RenderNode => <Text>{`  ${fit(text, own(text, '', width))}  `}</Text>
  // The control cells (controls.tsx) on this drawing's elements, each its own width in a row whose
  // label column is `width`: an On/Off toggle, a text or number field, a plain action.
  const toggle = (key: string, on: boolean, press: () => void, words?: readonly [string, string]): RenderNode => toggleCell(els, key, on, press, words)
  const field = (key: string, shown: string, width: number, press: () => void): RenderNode => fieldCell(els, key, shown, own(shown, '✎', width), press)
  const action = (key: string, label: string, width: number, press: () => void): RenderNode => actionCell(els, key, label, own(label, '', width), press)
  // A choice row's control, `<value> ▾`: a press opens the row's option list under it (any other
  // closes: one open list at a time), or closes it.
  const pick = (key: string, shown: string, width: number, button = `set-${key}`): RenderNode =>
    pickCell(els, button, shown, own(shown, '▾', width), () => {
      toggleList(key)
      bump($, 'panel')
    })
  // The open list's option rows under its row, none while `key`'s list is shut: one per option in
  // the control column (a wider `width` puts them under a table's column), all at the widest
  // option's width, an option's `about` in the hint's place; a press closes the list and picks it.
  const optionRows = (key: string, list: readonly { value: string; label: string; about?: string }[], width: number, choose: (value: string) => void): void => {
    if (openList !== key) return
    const ctrl = Math.max(...list.map(one => own(one.label, '', width)))
    for (const one of list) {
      const press = (): void => {
        openList = undefined
        bump($, 'panel')
        choose(one.value)
      }
      body.push(gridRow(`${key}:${one.value}`, '', width, actionCell(els, `pick-${key}:${one.value}`, one.label, ctrl, press), one.about ?? ''))
    }
  }
  // A button that shows its row's detail in this panel (detail-pane.tsx): `detail` reads local files only,
  // no model call; a failed read or open goes to the log. `plain` draws the label bare (the ⓘ).
  const opens = (key: string, label: string, detail: () => Detail | Promise<Detail>, plain = false): RenderNode => (
    <Button
      key={key}
      label={label}
      plain={plain || undefined}
      onPress={() =>
        void Promise.resolve()
          .then(detail)
          .then(d => openDetail($, d))
          .catch((err: unknown) => logError($, `deck: the detail: ${err}`))
      }
    />
  )
  // Draft the row's detail in the prompt box without sending it.
  const investigates = (key: string, detail: () => Detail | Promise<Detail>, label = 'Investigate'): RenderNode => (
    <Button
      key={key}
      label={label}
      onPress={() =>
        void Promise.resolve()
          .then(detail)
          .then(d => investigate($, d))
          .catch((err: unknown) => logError($, `deck: ${label}: ${err}`))
      }
    />
  )
  // View and Investigate beside a row's control, in one row; View keeps the `-more` key the ⋯ had.
  const withView = (control: RenderNode, key: string, detail: () => Detail | Promise<Detail>): RenderNode => (
    <Box flexDirection="row" gap={1}>
      {control}
      {opens(key, 'View', detail)}
      {investigates(key.replace(/-more$/, '-investigate'), detail)}
    </Box>
  )
  // The ⋯ beside a row's control, with the control in one row.
  const withMore = (control: RenderNode, key: string, detail: () => Detail | Promise<Detail>): RenderNode => (
    <Box flexDirection="row" gap={1}>
      {control}
      {opens(key, '⋯', detail)}
    </Box>
  )
  // One pane row per entry of `rows`, at one `width` label column, each control its own width: the
  // same drawing the generic loop gives a section, used here for the colors tab's two parts too.
  // A keepalive row draws through its own file, with the kit (the drawing's own) in its hand.
  const drawRows = (rows: DeckPanelRow[], width: number, entries = DECK_LIST): void => {
    for (const row of rows) {
      const entry = entries.find(one => one.key === row.key)!
      const hint = entry.hint ?? ''
      if (row.type === 'bool') {
        body.push(gridRow(row.key, row.label, width, toggle(`set-${row.key}`, config.values[row.key] === true, () => save($, row.key, config.values[row.key] !== true)), hint))
      } else if (row.type === 'choice') {
        body.push(gridRow(row.key, row.label, width, pick(row.key, row.shown, width), hint))
        optionRows(row.key, marked(entry.choices ?? [], String(config.values[row.key] ?? '')), width, value => save($, row.key, value))
      } else if (row.type === 'text' || row.type === 'number') {
        // The closed button shows the value cut to the column; the open field shows it whole.
        if (Input !== undefined)
          body.push(
            gridRow(
              row.key,
              row.label,
              width,
              editing === row.key ? (
                <Input
                  key={inputKey(`set-${row.key}`)}
                  value={String(config.values[row.key] ?? '')}
                  onSubmit={value => {
                    submitted(`set-${row.key}`)
                    closeField($, row.key)
                    save($, row.key, fieldValue(row.type, value, entry.word))
                  }}
                />
              ) : (
                field(`edit-${row.key}`, row.shown, width, () => void openField($, row.key))
              ),
              hint,
            ),
          )
      } else if (row.type === 'color') {
        const shown = colorShown(entry.target ?? '', String(config.values[row.key] ?? ''))
        const ctrl = own(shown.swatch === undefined ? shown.text : `██ ${shown.text}`, '', width)
        body.push(
          gridRow(
            row.key,
            row.label,
            width,
            <Button
              key={`color-${row.key}`}
              onPress={() => {
                picking = row.key
                bump($, 'panel')
              }}
            >
              {shown.swatch === undefined ? null : <Text color={shown.swatch}>██</Text>}
              {swatchText(shown, ctrl)}
            </Button>,
            hint,
          ),
        )
      } else if (row.type === 'highlight') {
        const hex = String(config.values[row.key] ?? DEFAULT_SELECTION)
        const picked = SELECTION_COLORS.find(one => one.hex === hex)
        const ctrl = own(`██ ${picked?.name ?? hex}`, '', width)
        body.push(
          gridRow(
            row.key,
            row.label,
            width,
            <Button
              key={`highlight-${row.key}`}
              onPress={() => {
                picking = row.key
                bump($, 'panel')
              }}
            >
              <Text color={hex}>██</Text>
              {swatchText({ swatch: hex, text: picked?.name ?? hex }, ctrl)}
            </Button>,
            hint,
          ),
        )
      } else if (row.type === 'keepalive') {
        drawKeepaliveRow($, kit, ttlOf(row.key), fixRow(ttlOf(row.key), config.values[row.key]), width)
      } else if (row.type === 'itemList') {
        // One row per item: a Shown/Hidden toggle, a press that flips left and right, and one step up or down.
        const items = (config.values[row.key] as DeckItem[] | undefined) ?? []
        for (const item of items) {
          const label = entry.items?.find(one => one.key === item.key)?.label ?? item.key
          const one = `${row.key}:${item.key}`
          body.push(
            <Box key={`item-${one}`} flexDirection="row" gap={1}>
              <Text>{fit(label, width)}</Text>
              {/* The ⓘ column's blank cells, so the toggle starts at the grid rows' control x. */}
              {infoColumn ? <Text>{' '.repeat(infoWidth)}</Text> : null}
              {toggle(`shown-${one}`, item.shown, () => save($, row.key, items.map(had => (had.key === item.key ? { ...had, shown: !had.shown } : had))), ['Shown', 'Hidden'])}
              {action(`side-${one}`, item.side, width, () => save($, row.key, items.map(had => (had.key === item.key ? { ...had, side: had.side === 'left' ? 'right' : 'left' } : had))))}
              <Button key={`up-${one}`} label="↑" onPress={() => save($, row.key, shifted(items, item.key, -1))} />
              <Button key={`down-${one}`} label="↓" onPress={() => save($, row.key, shifted(items, item.key, 1))} />
            </Box>,
          )
        }
      }
    }
  }
  // The kit drawRows' keepalive branch hands on: every row helper and this drawing's elements,
  // body, config and ⓘ column in one object ($ stays a parameter, never a value).
  const kit = {
    Box,
    Button,
    Text,
    Input,
    body,
    config,
    gridRow,
    own,
    textCell,
    toggle,
    field,
    action,
    pick,
    optionRows,
    heading,
    spacer,
    problemRow,
    opens,
    investigates,
    withView,
    withMore,
    infoColumn,
    infoWidth,
    drawRows,
  }
  return kit
}

/** What every draw<Tab> takes: one drawing's kit (makeKit). */
export type Kit = ReturnType<typeof makeKit>
