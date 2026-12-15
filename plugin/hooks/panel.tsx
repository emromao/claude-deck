// The settings panel: the band's deck menU label and the /deck command open a dialog pane drawn from the
// settings list (list.ts) and the config atom (config.ts); a control per setting writes the file
// through saveSetting, a status.* one re-applies the status line after it, a colors.* one the theme;
// the claude section draws its own rows from the /config rows and ~/.claude/settings.json (claude.ts),
// and the economy tab draws the claude section's model, compaction and tool-output rows with that
// same code (they write settings.json and env, not deck config),
// the agents section its own from the agent rules and the agent files (agents.ts), the plugins section its
// Ponytail part (only with ponytail installed) from ponytail's files (ponytail-config.ts), its Coding
// rules part from deck's rule files in ~/.claude/rules (rules.ts) and its plugins, skills, MCP servers and recommended plugins from Claude's files (plugins.ts), and the layout
// tab holds the prompt selection (select.ts) and the theme after its own rows (the colors rows have
// no tab button); the hooks tab draws its switches; the tools tab runs the hygiene skills and shows
// their last run (tools-tab.ts), and writes the health and economy reports (reports.ts); the models tab
// draws the model economics chart (model-econ-chart.ts) from the job's extract and starts the job, the page
// server and the publish copy (model-econ.ts); the health
// tab shows deck's own checks (health-run.ts), the Claude Code
// sessions (health-tab.ts) and the read-only Matchers row (hooks-tab.ts); the home tab, the
// first, shows deck's state at a glance with 3 toggles (tab-home.tsx). The band also mounts the selection's
// hidden action buttons (selectBand), so the Global keybindings reach them while deck owns the band,
// and draws the health warning line over itself while a check is a problem.
// The layout switches and the metrics line work only in the fullscreen terminal, said by a dim note
// row when the pane draws anywhere else; the status section previews the line with the script
// itself. Every tab draws on one grid (grid.ts): a label, an optional ⓘ column, a control and a dim
// hint, one line per row, every control at one x. Pure view helpers and the notes are exported for the tests.
// The tabs draw in one file each (tab-*.tsx) with the row kit (panel-kit.tsx); this file draws the
// band, the tab rows and the Closes, and re-exports the names the tests import from here.
import { atom, read } from 'claude-code'
import type { EngineInterface, On, RenderElement, RenderNode } from 'claude-code'

import { ownPendingCount } from './applied'
import { scanAgents } from './agents'
import { CLOSE_BG } from './controls'
import { DEFAULT_CONFIG, loadConfig, nextChoice, saveSetting } from './config'
import { clearDetail, shownDetail } from './detail'
import { detailView } from './detail-pane'
import type { HealthCheck } from './health-checks'
import { logError } from './health-log'
import { healthLine, healthProblems } from './health-run'
import { ROW_INFO } from './info'
import { anyRowOn } from './keepalive'
import { stopLabel, toggleStop } from './keepalive-stop'
import { LEADER_KEYS } from './leader'
import { DECK_LIST } from './list'
import { scanPicker } from './model-picker'
import { asciiTree, closeList, fieldValue, HEADING_BG, HEADING_FG, makeKit, moveItem, PANE, rowsOf, saveProblem, setEditing, setPicking } from './panel-kit'
import type { DeckPanelRow } from './panel-kit'
import { bump } from './redraw'
import { bandWorthMark } from './script-suggest'
import { selectBand } from './select'
import { AGENTS_HEAD, AGENTS_LEGEND, AGENTS_NOTE, AGENTS_PARTS, AGENTS_REMOVE_NOTE, AGENTS_STEPS_NOTE, drawClaude, ECONOMY_NOTE, ECONOMY_PARTS, ENV_NOTE, LAYOUT_PARTS, PART_NOTES } from './tab-claude'
import { clearHealth, drawHealth } from './tab-health'
import { clearHome, drawHome } from './tab-home'
import { drawHooks, HOOKS_NOTE } from './tab-hooks'
import { CHAT_NOTE, drawLayout, drawPicker, KEYS_NOTE, MANAGED_NOTE, SELECTION_NOTE, THEME_NOTE } from './tab-layout'
import { ARTIFACT_ASK, clearModels, drawModels, MODELS_ROWS } from './tab-models'
import { clearPlugins, drawPlugins, MCP_NOTE, PLUGINS_NOTE, RULES_NOTES, SKILL_STATES, SKILLS_NOTE } from './tab-plugins'
import { clearRemoveAsk, clearTools, drawTools, reportCells } from './tab-tools'
import { closeRow, tabRows } from './tabs'
import type { DeckSetting } from '../types'

// nextChoice lives in config.ts (no import cycle with the section modules); the tests import it from here.
export { nextChoice }
// The names the tests and detail-pane.tsx import from here: the kit's and the tab files' own (a function
// that takes $ is imported from its own file: the loader refuses its re-export).
export { fieldValue, HEADING_BG, HEADING_FG, moveItem, PANE, rowsOf }
export type { DeckPanelRow }
export { AGENTS_HEAD, AGENTS_LEGEND, AGENTS_NOTE, AGENTS_PARTS, AGENTS_REMOVE_NOTE, AGENTS_STEPS_NOTE, ECONOMY_NOTE, ECONOMY_PARTS, ENV_NOTE, LAYOUT_PARTS, PART_NOTES }
export { HOOKS_NOTE }
export { CHAT_NOTE, KEYS_NOTE, MANAGED_NOTE, SELECTION_NOTE, THEME_NOTE }
export { ARTIFACT_ASK, MODELS_ROWS }
export { MCP_NOTE, PLUGINS_NOTE, RULES_NOTES, SKILL_STATES, SKILLS_NOTE }
export { reportCells }

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)
// The loader takes this literal from this file: the panel topic's redraw counter.
const REDRAW = { plugin: 'deck', key: 'redraw' } as const
// The band's chat view word, 1 blue per view (compact, texts, full); the deck menu's fill.
const VIEW_BLUE = ['#9ec5ff', '#5fa8ff', '#3d7eff']
const MENU_BG = '#3a3a3a'

// The tab buttons' labels: the economy tab holds the cache rows and the layout one the colors rows,
// so the bars are named for what they are; every other tab keeps its section name (lowercase).
export const TAB_LABELS: Readonly<Record<string, string>> = { status: 'bottom bar', metrics: 'metrics bar' }

// The section whose rows the pane shows; a drawing that finds it gone falls back to the first.
// Home on the process's first open; module state, so a later open keeps the last tab chosen.
let chosen = 'home'

export const NEEDS_FULLSCREEN = 'needs fullscreen: layout and metrics line are off'

/** The list's sections, in list order, no duplicates. */
export function sectionsOf(list: DeckSetting[]): string[] {
  return [...new Set(list.map(entry => entry.section))]
}

/** The dim note row's text, '' on a fullscreen terminal: what the mod draws and this line sets. */
export function fullscreenNote(surface: string, isFullscreen: boolean | undefined): string {
  return surface === 'terminal' && isFullscreen === true ? '' : NEEDS_FULLSCREEN
}

/** The band's warning line over it (undefined: none) and its !: a restart pending or a health problem. */
export function bandParts(problems: readonly HealthCheck[], pending: number): { line?: string; bang: boolean } {
  return { line: healthLine(problems), bang: pending > 0 || problems.length > 0 }
}

/** Shows `tab`'s rows as a tab button press does: no detail, no open pick or list, each tab's per-choice reads again; then redraws. */
export function chooseTab($: EngineInterface, tab: string): void {
  clearDetail()
  chosen = tab
  setPicking(undefined)
  closeList()
  clearTools()
  clearModels()
  clearHealth()
  clearHome()
  clearPlugins()
  bump($, 'panel')
}

/** Re-reads the config file (another session may have saved since) and the agent files, and opens the pane. */
async function openPanel($: EngineInterface): Promise<void> {
  await Promise.all([
    loadConfig($).catch((err: unknown) => logError($, `deck: the config: ${err}`)),
    scanAgents($).catch((err: unknown) => logError($, `deck: the agent files: ${err}`)),
    scanPicker($).catch((err: unknown) => logError($, `deck: the model picker: ${err}`)),
  ])
  setEditing(undefined)
  setPicking(undefined)
  closeList()
  clearDetail()
  clearRemoveAsk()
  await $.ui.open(PANE)
}

/** The band button, the /deck command and the pane itself; the command's name is registered in register. */
export function registerPanel(on: On): void {
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    // Read while drawing: the applied watch's bump (a restart mark changed) redraws this row alone.
    await read($, { ...REDRAW, id: 'panel' })
    const { Box, Button, Text } = $.ui.resolve(e)
    // A row waits for this session's restart, or a health problem: module state, no read here.
    const { line, bang } = bandParts(healthProblems(), ownPendingCount())
    // A suggestion worth a Make (script-suggest.ts): module state, no read here.
    const mark = bandWorthMark()
    // The key row at the right: each label names its leader key (leader.ts) inside the word, bold and
    // underlined; only deck menu takes a click. c and t reach deck by hidden buttons that carry the
    // key's spare engine action (Button `action`), as the selection's do.
    const leader = (hint: 'cache' | 'view' | 'menu') => LEADER_KEYS.find(row => row.hint === hint)!
    const keyed = (hint: 'cache' | 'view' | 'menu', label: string) => {
      const at = label.indexOf(leader(hint).key)
      return [
        label.slice(0, at),
        <Text key="key" bold underline>
          {label[at]}
        </Text>,
        label.slice(at + 1),
      ]
    }
    const cache = await stopLabel($).catch((err: unknown) => {
      logError($, `deck: the cache refresh label: ${err}`)
      return 'on'
    })
    // With no keepalive row On the warmer never runs: the label stays and its toggle works, in grey.
    const warmer = anyRowOn((await read($, CONFIG)).values)
    // Returned, not voided: the press settles once the stop is written and the row redrawn.
    const stop = () => toggleStop($).then(() => bump($, 'panel'), (err: unknown) => logError($, `deck: the cache refresh stop: ${err}`))
    // The chat view: a press writes the next one to layout.chatView as the panel does. Terminal
    // fullscreen only, like the rest of the layout.
    const views = ['compact', 'texts', 'full']
    // Unset or an unknown value draws as full, as register.tsx does.
    const found = views.indexOf(String((await read($, CONFIG)).values['layout.chatView']))
    const at = found < 0 ? views.length - 1 : found
    const flip = () => void saveSetting($, 'layout.chatView', views[(at + 1) % views.length]!).catch(err => logError($, `deck: the chat view: ${err}`))
    const fullscreen = fullscreenNote(e.surface, e.viewport?.isFullscreen) === ''
    const band = (
      <Box key="deck-band" justifyContent="flex-end">
        {await selectBand($, e)}
        <Box flexDirection="row" display="none">
          <Button key="carrier-cache" action={leader('cache').action} plain dimColor label="·" onPress={stop} />
          {fullscreen ? <Button key="carrier-view" action={leader('view').action} plain dimColor label="·" onPress={flip} /> : null}
        </Box>
        <Box key="deck-keys" gap={1}>
          <Text color="text" dimColor={!warmer}>
            {keyed('cache', 'cache refresh:')}{' '}
            <Text color={warmer ? (cache === 'on' ? 'green' : 'red') : undefined} dimColor={!warmer}>
              {cache}
            </Text>
          </Text>
          {fullscreen ? (
            <Text color="text" dimColor>
              |
            </Text>
          ) : null}
          {fullscreen ? (
            <Text color="text">
              {keyed('view', 'chat:')} <Text color={VIEW_BLUE[at]}>{views[at]}</Text>
            </Text>
          ) : null}
          {/* A plain Button: a labelled one adds its own brackets. Its fill starts at the separator. */}
          <Button key="deck-open" plain onPress={() => void openPanel($)}>
            <Text color="white" backgroundColor={MENU_BG}>
              | {keyed('menu', 'deck menu')}{' '}
            </Text>
          </Button>
        </Box>
        {bang ? <Text color="yellow">!</Text> : null}
        {mark ? (
          <Text key="deck-worth" color="cyan">
            {mark}
          </Text>
        ) : null}
      </Box>
    )
    if (line === undefined) return band
    return (
      <Box flexDirection="column">
        <Text key="deck-health-line" color="yellow" wrap="truncate-end">
          {line}
        </Text>
        {band}
      </Box>
    )
  })
  on('command.run', { command: 'deck' }, async $ => {
    await openPanel($)
    return { text: 'deck settings opened.' }
  })
  on('ui.render', { component: 'Pane', requestId: 'deck' }, async ($, e) => {
    // Read while drawing: this file's presses and the applied watch's bumps redraw this pane alone.
    await read($, { ...REDRAW, id: 'panel' })
    const config = await read($, CONFIG)
    // The selection and colors parts draw in the layout tab.
    const sections = sectionsOf(DECK_LIST).filter(one => one !== 'selection' && one !== 'colors')
    // The home, tools and health tabs have no settings-list rows: they draw their own (the status
    // rows, the hygiene skills, the sessions); tabRows (tabs.ts) puts every tab in its group row, so the list's
    // order stops mattering here.
    sections.push('home')
    sections.push('tools')
    sections.push('health')
    if (!sections.includes(chosen)) chosen = sections[0]!
    const rows = tabRows(sections)
    const closeAt = closeRow(rows, one => TAB_LABELS[one] ?? one)
    // One kit per drawing (panel-kit.tsx): the elements, the body every row goes into and the row
    // helpers; the ⓘ column only on a tab with row explanations (info.ts).
    const body: RenderNode[] = []
    const kit = makeKit($, e, config, body, Object.values(ROW_INFO).some(one => one.tab === chosen))
    const { Box, Button, Text, problemRow } = kit
    // ASCII lines On: the panel's glyphs as one-cell ASCII too, as the timeline's.
    const drawn = (rows: RenderNode[]): RenderElement => {
      const tree = <Box flexDirection="column">{rows}</Box>
      return config.values['layout.ascii'] === true ? asciiTree(tree) : tree
    }
    // The large red Close (the engine's close mark on the frame is one small cell, hard to find):
    // one at the first row's right, one at the bottom of every tab and of the detail view.
    const close = (key: string): RenderNode => (
      <Button key={key} role="dismiss" label="Close" onPress={() => void $.ui.close({ id: PANE.id }).catch(err => logError($, `deck: the panel did not close: ${err}`))}>
        <Text bold color="white" backgroundColor={CLOSE_BG}>
          {'  ✕  Close  '}
        </Text>
      </Button>
    )
    body.push(
      // The tabs in their three group rows on the heading band, each row its dim group name, then
      // its buttons; the narrowest row keeps the Close at its right (the Claude row is the widest).
      <Box key="top" flexDirection="column" backgroundColor={HEADING_BG}>
        {rows.map((row, at) => (
          <Box key={row.group} flexDirection="row" gap={1}>
            <Text dimColor>{row.group}</Text>
            <Box flexDirection="row" flexWrap="wrap" columnGap={1} flexGrow={1}>
              {row.tabs.map(one => (
                <Button
                  key={`section-${one}`}
                  label={TAB_LABELS[one] ?? one}
                  variant={one === chosen ? 'primary' : undefined}
                  onPress={() => chooseTab($, one)}
                />
              ))}
            </Box>
            {/* No shrink: a narrow pane cuts the tabs, never the Close. */}
            {at === closeAt ? <Box flexShrink={0}>{close('deck-close')}</Box> : null}
          </Box>
        ))}
      </Box>,
    )
    const note = fullscreenNote(e.surface, e.viewport?.isFullscreen)
    if (note !== '') body.push(
      <Text key="note" dimColor wrap="truncate-end">
        {note}
      </Text>,
    )
    if (config.warning !== '') body.push(problemRow('warning', config.warning))
    if (saveProblem !== '') body.push(problemRow('save-problem', saveProblem))
    // A ⋯ press's detail (detail-pane.tsx) draws in place of the chosen tab's rows; Back shows them again.
    const detail = shownDetail()
    if (detail !== undefined) {
      body.push(
        ...detailView($, e, detail, () => {
          clearDetail()
          bump($, 'panel')
        }),
      )
      body.push(close('deck-close-bottom'))
      return drawn(body)
    }
    // One tab file draws the chosen tab's rows (the layout one three tabs, the claude one three); the
    // open color picker draws after the layout tab's rows.
    if (chosen === 'layout' || chosen === 'metrics' || chosen === 'status') await drawLayout($, kit, chosen, e)
    if (chosen === 'claude' || chosen === 'agents' || chosen === 'economy') await drawClaude($, kit, chosen)
    if (chosen === 'plugins') await drawPlugins($, kit)
    drawPicker($, kit, chosen)
    if (chosen === 'hooks') await drawHooks($, kit)
    if (chosen === 'tools') drawTools($, kit)
    if (chosen === 'models') drawModels($, kit)
    if (chosen === 'health') drawHealth($, kit)
    if (chosen === 'home') drawHome($, kit)
    body.push(close('deck-close-bottom'))
    return drawn(body)
  })
}
