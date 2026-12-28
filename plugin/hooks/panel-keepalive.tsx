// The economy tab's keepalive row (one per cache TTL), drawn on two lines: the On/Off switch and
// the profile dropdown on the grid row with the hint, then the three window boxes with their field
// words on a 2nd line at the control column, and the unit word in bold — min for the 5m row's
// minutes, pings for the 1h row's ping counts, in the theme's suggestion and warning colors (a
// colors.* override stored, else the theme key itself). A box press opens the field; profile B
// draws dashes that take no input. Every control saves the whole row object; the drawn row is the
// config's fixed row, so a save re-reads it whole.
import type { EngineInterface, RenderNode } from 'claude-code'

import { actionCell } from './controls'
import { ROW_KEY, ROW_PROFILES, editValue, pickProfile } from './keepalive-row'
import type { KeepaliveRow, RowTtl } from './keepalive-row'
import type { PauseState } from './keepalive-rules'
import { DECK_LIST } from './list'
import { closeField, editing, inputKey, marked, openField, save, submitted } from './panel-kit'
import type { Kit } from './panel-kit'
import { colorShown } from './theme'
import { textWidth } from './width'

// The three windows in their draw order, as the row's ⓘ explanation names them.
const STATES: readonly PauseState[] = ['waiting', 'delivered', 'mid']

/** Draws one keepalive row of `ttl` from its fixed `row`, at the tab's label column `width`. */
export function drawKeepaliveRow($: EngineInterface, kit: Kit, ttl: RowTtl, row: KeepaliveRow, width: number): void {
  const { Box, Button, Text, Input, body, config, gridRow, toggle, pick, optionRows, infoColumn, infoWidth } = kit
  const key = ROW_KEY[ttl]
  const entry = DECK_LIST.find(one => one.key === key)
  const hint = entry?.hint ?? ''
  const unit = ttl === 'FiveMin' ? 'min' : 'pings'
  const unitColor = colorShown(ttl === 'FiveMin' ? 'suggestion' : 'warning', String(config.values[ttl === 'FiveMin' ? 'colors.suggestion' : 'colors.warning'] ?? '')).swatch ?? undefined
  const saveRow = (next: KeepaliveRow): void => save($, key, next)
  // One window box: a dash on B (no input), else the field while it is open, else the number as a
  // button that opens it; the submit clamps, goes custom and saves the whole row.
  const box = (state: PauseState): RenderNode =>
    row.profile === 'B' ? (
      <Text key={`dash-${key}:${state}`}>-</Text>
    ) : editing === `${key}:${state}` && Input !== undefined ? (
      <Input
        key={inputKey(`set-${key}:${state}`)}
        value={String(row[state])}
        onSubmit={value => {
          submitted(`set-${key}:${state}`)
          closeField($, `${key}:${state}`)
          // An emptied field changes nothing: Number('') is 0.
          if (value.trim() !== '') saveRow(editValue(ttl, row, state, Number(value)))
        }}
      />
    ) : (
      actionCell({ Button, Text }, `edit-${key}:${state}`, String(row[state]), textWidth(String(row[state])), () => void openField($, `${key}:${state}`))
    )
  // Line 1: the switch and the dropdown at the control column, the hint after them (whole: what
  // they leave is more than any of this tab's hints hold).
  body.push(
    gridRow(
      key,
      entry?.label ?? key,
      width,
      <Box flexDirection="row" gap={1}>
        {toggle(`set-${key}`, row.on, () => saveRow({ ...row, on: !row.on }))}
        {pick(`${key}:profile`, row.profile, width, `set-${key}:profile`)}
      </Box>,
      hint,
    ),
  )
  // Line 2 at the control column (label cell, ⓘ cells, control): each window its word and its box,
  // then the unit word. The widest line 2 is 73 of 92 columns, so the full words always fit.
  const windows: RenderNode[] = STATES.flatMap(state => [<Text key={`word-${key}:${state}`}>{state}</Text>, box(state)])
  windows.push(
    <Text key={`unit-${key}`} bold color={unitColor}>
      {unit}
    </Text>,
  )
  body.push(
    <Box key={`${key}:2`} flexDirection="row">
      <Box flexShrink={0}>
        <Text>{`${' '.repeat(width)} `}</Text>
      </Box>
      {infoColumn ? (
        <Box flexShrink={0}>
          <Text>{' '.repeat(infoWidth)}</Text>
          <Text> </Text>
        </Box>
      ) : null}
      <Box flexShrink={0} flexDirection="row" gap={1}>
        {windows}
      </Box>
    </Box>,
  )
  optionRows(`${key}:profile`, marked(ROW_PROFILES[ttl], row.profile), width, value => saveRow(pickProfile(ttl, row, value)))
}
