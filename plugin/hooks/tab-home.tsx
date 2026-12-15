// The home tab, the panel's first (layout B1): the operator's art on the left 35 columns, then from
// column 37 DECK in block letters with the overall word, the 7 status rows (home-status.ts), the 3
// toggles and the version at the bottom right. The file sources (home-read.ts), the Auto compact row's /config and scope reads are read once per tab choice and again on a draw
// after a health tick's interval, the way the health tab reads its sessions; the Deck and Health
// rows are memory reads on every draw. A row press opens the tab that owns its data (chooseTab);
// a toggle writes through the same function its own tab uses.
import type { ConfigRow, EngineInterface, RenderNode } from 'claude-code'

import { claudeCurrent, claudeRow, nextClaudeValue, setClaude } from './claude'
import { forcedNote, readLayers } from './forced'
import type { DeckLayers } from './forced'
import { cut, fit, PANEL_COLUMNS } from './grid'
import { HEALTH_TICK_MS, healthProblems, lastHealth } from './health-run'
import { DECK_ART, DECK_TITLE } from './home-art'
import { readHomeSources } from './home-read'
import type { HomeSources } from './home-read'
import { deckRow, economyRow, healthRow, lastErrorRow, mcpRow, overall, versionText, wrapperRow } from './home-status'
import type { HomeRow, Mark } from './home-status'
import { fixRow, ROW_KEY } from './keepalive-row'
import type { RowTtl } from './keepalive-row'
import { DECK_LIST } from './list'
import { chooseTab } from './panel'
import { pressThen, save } from './panel-kit'
import type { Kit } from './panel-kit'
import { bump } from './redraw'

// The art's column, then 1 blank column: the status column starts at column 37.
const ART_COLUMNS = 35
const RIGHT_COLUMNS = PANEL_COLUMNS - ART_COLUMNS - 1
// A status row: the mark, 1 space, the label padded to 11, 1 space, the note.
const LABEL_COLUMNS = 11
const NOTE_COLUMNS = RIGHT_COLUMNS - LABEL_COLUMNS - 3
// A toggle row: the label padded to 13 (the longest is 12), then the switch.
const TOGGLE_LABEL_COLUMNS = 13
const MARK_COLOR: Record<Mark, string | undefined> = { '✓': 'green', '✗': 'red', '△': 'yellow', '›': undefined }
const WORD_COLOR: Record<ReturnType<typeof overall>, string> = { '✓ OK': 'green', '△ WARN': 'yellow', '✗ FAIL': 'red' }
const TOGGLES: readonly { ttl: RowTtl; label: string }[] = [
  { ttl: 'FiveMin', label: '5m keepalive' },
  { ttl: 'OneHour', label: '1h keepalive' },
]
const AUTO_COMPACT = DECK_LIST.find(one => one.key === 'claude.autoCompact')

// What a tab choice reads (undefined: not read yet), when, and whether that read is on the way.
type HomeRead = { sources: HomeSources; configRows: ConfigRow[]; layers: DeckLayers; atMs: number }
let homeInfo: HomeRead | undefined
let homeReading = false
// The last toggle press's failure, the tab's red row; '' after a good press.
let homeProblem = ''

/** A tab choice reads the home sources again. */
export function clearHome(): void {
  homeInfo = undefined
}

/** The home tab's art, title, rows, toggles and version. */
export function drawHome($: EngineInterface, kit: Kit): void {
  const { Box, Button, Text, body, config, problemRow, toggle } = kit
  if (homeInfo !== undefined && Date.now() - homeInfo.atMs > HEALTH_TICK_MS) homeInfo = undefined
  if (homeInfo === undefined && !homeReading) {
    homeReading = true
    // Every part of the read falls back, so a failure cannot leave it unread and redraw forever; no
    // cwd reads no project servers.
    void $.session
      .cwd()
      .catch(() => '')
      .then(cwd =>
        Promise.all([
          readHomeSources($, cwd),
          $.config.list().catch(() => []),
          readLayers($).catch(() => ({})),
        ]),
      )
      .then(([sources, configRows, layers]) => (homeInfo = { sources, configRows, layers, atMs: Date.now() }))
      .catch((err: unknown) => $.ui.log(`deck: the home tab read: ${err}`, { to: 'debug' }))
      .finally(() => {
        homeReading = false
        bump($, 'panel')
      })
  }
  const now = Date.now()
  const info = homeInfo
  const waiting = (key: string, label: string): HomeRow => ({ key, mark: '›', label, note: '…' })
  const rows: HomeRow[] = [
    deckRow(config.warning),
    healthRow(lastHealth() === undefined ? undefined : healthProblems().length),
    info === undefined ? waiting('mcp', 'MCP') : mcpRow(info.sources.mcpRecord, info.sources.mcpConfigured, info.sources.mcpDisabled, now),
    info === undefined ? waiting('wrapper', 'Wrapper') : wrapperRow(config.values['plugins.launchWrapper'] !== false, info.sources.wrapperActive),
    info === undefined ? waiting('economy', 'Economy') : economyRow(info.sources.report, now),
    info === undefined ? waiting('error', 'Last error') : lastErrorRow(info.sources.lastErrorLine, now),
  ]
  const word = overall(rows)
  const line = (key: string, text: string): RenderNode => (
    <Text key={key} wrap="truncate-end">
      {text}
    </Text>
  )
  const rowNode = (row: HomeRow): RenderNode => {
    const parts = [
      <Text key="mark" color={MARK_COLOR[row.mark]} dimColor={row.mark === '›' || undefined}>
        {row.mark}
      </Text>,
      <Text key="text">{` ${fit(row.label, LABEL_COLUMNS)} ${cut(row.note, NOTE_COLUMNS)}`}</Text>,
    ]
    const jump = row.jump
    if (jump === undefined)
      return (
        <Box key={`home-row-${row.key}`} flexDirection="row">
          {parts}
        </Box>
      )
    return (
      <Button key={`home-row-${row.key}`} label={row.label} plain onPress={() => chooseTab($, jump)}>
        {parts}
      </Button>
    )
  }
  const toggleRow = (key: string, label: string, control: RenderNode, hint: string): RenderNode => (
    <Box key={key} flexDirection="row" gap={1}>
      <Text>{fit(label, TOGGLE_LABEL_COLUMNS - 1)}</Text>
      {control}
      {hint !== '' ? <Text dimColor>{cut(hint, RIGHT_COLUMNS - TOGGLE_LABEL_COLUMNS - 13)}</Text> : null}
    </Box>
  )
  const toggles = TOGGLES.map(({ ttl, label }) => {
    const key = ROW_KEY[ttl]
    const alive = fixRow(ttl, config.values[key])
    return toggleRow(`home-toggle-${key}`, label, toggle(`home-set-${key}`, alive.on, () => save($, key, { ...alive, on: !alive.on })), '')
  })
  // Auto compact as the claude tab draws it: /config's value (Claude's default when unset), no
  // switch while a trusted source locks it, a scope that forces it in the hint.
  // A Claude Code whose /config lists no autoCompact gets no toggle, as the claude tab drops the row.
  const configRow = info?.configRows.find(one => one.key === AUTO_COMPACT?.target)
  if (AUTO_COMPACT !== undefined && info !== undefined && configRow !== undefined) {
    const entry = AUTO_COMPACT
    const view = claudeRow(entry, configRow, info.layers.user, info.layers.managed)
    const current = claudeCurrent(entry, configRow, info.layers.user, info.layers.managed)
    const press = (): void =>
      pressThen(
        $,
        () => setClaude($, entry, nextClaudeValue(view, current)).then(clearHome),
        text => (homeProblem = text),
      )
    const control = view.control === 'toggle' ? toggle(`home-set-${entry.key}`, view.shown === 'On', press) : <Text>{view.shown}</Text>
    toggles.push(toggleRow(`home-toggle-${entry.key}`, 'Auto compact', control, view.note || (forcedNote(entry, info.layers) ?? '')))
  } else if (info === undefined) toggles.push(toggleRow('home-toggle-claude.autoCompact', 'Auto compact', <Text>…</Text>, ''))
  if (homeProblem !== '') body.push(problemRow('home-problem', homeProblem))
  body.push(
    <Box key="home" flexDirection="row" gap={1}>
      <Box key="home-art" flexDirection="column" width={ART_COLUMNS} flexShrink={0}>
        {DECK_ART.map((art, at) => line(`home-art-${at}`, fit(art, ART_COLUMNS)))}
      </Box>
      <Box key="home-status" flexDirection="column" flexGrow={1}>
        <Box key="home-title-0" flexDirection="row" gap={3}>
          <Text bold>{DECK_TITLE[0]}</Text>
          <Text bold color={info === undefined ? undefined : WORD_COLOR[word]}>
            {info === undefined ? '…' : word}
          </Text>
        </Box>
        {line('home-title-1', DECK_TITLE[1])}
        {line('home-gap-rows', ' ')}
        {rows.map(rowNode)}
        {line('home-gap-toggles', ' ')}
        {toggles}
        <Box key="home-version" flexDirection="row" justifyContent="flex-end">
          <Text dimColor>{info === undefined ? ' ' : versionText(info.sources.version, info.sources.update, config.values['hooks.updateCheck'] === true)}</Text>
        </Box>
      </Box>
    </Box>,
  )
}
