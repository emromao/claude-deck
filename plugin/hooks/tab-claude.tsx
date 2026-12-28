// The claude, agents and economy tabs: the claude section's rows from the /config rows and
// ~/.claude/settings.json (claude.ts), drawn by one function wherever they show: the claude tab its
// own parts, the economy tab the model, compaction and tool-output parts after its own deck rows
// (they write settings.json and env, not deck config), the agents tab the main agent's part above
// the sub-agent table drawn from the agent rules and the agent files (agents.ts).
import type { EngineInterface } from 'claude-code'

import { pendingHint, readPending } from './applied'
import { agentCells, agentFiles, agentName, agentGroups, agentTypes, conflictLine, EFFORT_CHOICES, modelConflicts, readInstructions, ruleOf, ruleOnly, updateRules, withoutRule, AGENT_COLUMNS } from './agents'
import { bypassDisabled, claudeCurrent, claudeRow, deckRow, envNumberInput, heldCurrent, heldRow, nextClaudeValue, numberInput, optionList, outputStyles, ROW_NOTES, setClaude, settingOverride, styleAbout, withStyles } from './claude'
import { readContextmon } from './contextmon-config'
import { actionCell, pickCell } from './controls'
import { forcedNote, inertNote, readLayers } from './forced'
import type { DeckLayers } from './forced'
import { fit, labelWidth } from './grid'
import { logError } from './health-log'
import { DECK_LIST } from './list'
import { markedChoices, modelChoices, pickerList } from './model-picker'
import { closeField, editing, inputKey, marked, openField, pressThen, rowsOf, submitted, toggleList } from './panel-kit'
import type { DeckPanelRow, Kit } from './panel-kit'
import { pluginSetOff } from './plugins'
import { bump } from './redraw'
import { readHeld } from './stored'
import type { DeckAgentRule, DeckSetting } from '../types'

// The claude parts the economy tab draws after its own rows, under their part headings: they write
// settings.json and env, not deck config, so the claude section's own drawing code draws them there.
export const ECONOMY_PARTS: readonly string[] = ['Session', 'Compaction', 'Tool output', 'Effort']
// The claude part the agents tab draws above the sub-agent table (the claude tab takes neither list).
export const AGENTS_PARTS: readonly string[] = ['Main agent']
// The claude part the layout tab draws after its own rows (the claude tab takes neither list): the
// reply's prose width, which deck's reply and summary rows follow too.
export const LAYOUT_PARTS: readonly string[] = ['Reply text']

// Every note below is one line within NOTE_MAX (grid.ts), the narrowest pane's row.
export const ENV_NOTE = 'settings.json env: open sessions take a new value; a ! row waits for a restart.'
// One dim note under a part heading of the claude tab (absent: none).
export const PART_NOTES: Record<string, string> = {
  Session: 'Subagent Auto = 5 min unless ENABLE_PROMPT_CACHING_1H=1; a ! row waits for a restart.',
  'Files & output': "Unset = Claude's default: 30 days; 30000 chars.",
  Safety: 'Permission mode: new sessions. A command On = in permissions.deny: Claude refuses it.',
  Environment: ENV_NOTE,
}
export const AGENTS_NOTE = 'Model: all agents. Effort: Agent tool calls only (workflow agents: role file or script).'
export const AGENTS_LEGEND = 'default: no rule. if unset: only when call and role file name none. always: replaces it.'
// Too long to append to AGENTS_NOTE within PANEL_COLUMNS (grid.ts): its own line under the legend.
export const AGENTS_STEPS_NOTE = "A <workflow>/<step>: brackets are the workflow's recommendation; only always replaces it."
// Drawn only when a row has the x button.
export const AGENTS_REMOVE_NOTE = 'x: removes a row that has only a rule. The row returns when the type runs again.'
export const AGENTS_HEAD = 'Agent type (role file)'
export const ECONOMY_NOTE = 'Off on a fresh install.'

const CONTEXTMON_LABEL = 'contextmon'
const CONTEXTMON_BUTTON = 'contextmon settings ›'

/** Runs /contextmon, which opens its settings pane; a failure toasts and logs. Returns undefined, or the error line. */
export async function openContextmon($: EngineInterface): Promise<string | undefined> {
  try {
    await $.command.run({ command: 'contextmon', args: '' })
    return undefined
  } catch (err) {
    const line = `could not open /contextmon: ${err instanceof Error ? err.message : String(err)}`
    $.ui.toast(line)
    logError($, line)
    return line
  }
}

// The claude section's red row: the last press's failure; '' after a good press.
let claudeProblem = ''

/** Applies one claude value, then redraws; its failure shows in the claude section's red row. */
function pressClaude($: EngineInterface, entry: DeckSetting, value: unknown): void {
  pressThen($, () => setClaude($, entry, value), text => (claudeProblem = text))
}

/** Runs one change of the agent rules, then redraws; its failure is logged and shows in the claude section's red row. */
function pressRules($: EngineInterface, write: () => Promise<unknown>): void {
  pressThen($, write, text => {
    claudeProblem = text === '' ? '' : `the agent rules: ${text}`
    if (text !== '') logError($, `deck: ${claudeProblem}`)
  })
}

/**
 * Changes one agent type's rule in the rules' queue; a field emptied ('' or false) goes, so an emptied rule
 * stays as {}. A model press (`models`) then toasts the type's first md line or agent file naming another model.
 */
function pressAgent($: EngineInterface, type: string, change: (rule: DeckAgentRule) => DeckAgentRule, models = false): void {
  let saved: Record<string, DeckAgentRule> = {}
  pressRules($, async () => {
    await updateRules($, rules => (saved = {
      ...rules,
      [type]: Object.fromEntries(Object.entries(change(ruleOf(rules, type))).filter(([, value]) => value !== '' && value !== false)),
    }))
    if (!models) return
    const first = modelConflicts(saved, agentFiles(), await readInstructions($)).find(one => one.type === type)
    if (first !== undefined) $.ui.toast(`deck: ${conflictLine(first)}`)
  })
}

/** Removes one agent type's rule in the rules' queue, and with it a row that has no other source. */
function removeAgent($: EngineInterface, type: string): void {
  pressRules($, () => updateRules($, rules => withoutRule(rules, type)))
}

// The economy tab's deck rows, each part under its heading, as drawClaudeRows draws the claude parts.
function drawParts(kit: Kit, rows: DeckPanelRow[], width: number): void {
  const { body, heading, drawRows } = kit
  let part: string | undefined
  for (const row of rows) {
    const now = DECK_LIST.find(one => one.key === row.key)?.part
    if (now !== part && now !== undefined) body.push(heading(`head-economy-${now}`, now))
    part = now
    drawRows([row], width)
  }
}

// The claude rows for `entries` (a subset of the claude section, in list order): the reads once
// per drawing, each part under its heading, the same rows and open-list/input behaviour wherever
// it draws — the claude tab with the entries of its own parts, the economy tab with its
// ECONOMY_PARTS entries, the agents tab with its AGENTS_PARTS ones. `own` (the economy tab's deck
// rows) draws first, on one grid with the claude rows, the way the health tab's three cards share
// one column; a `width` fixes the label column (the agents tab shares the agent table's); `known`: the
// settings layers when the caller read them for this drawing.
export async function drawClaudeRows($: EngineInterface, kit: Kit, entries: DeckSetting[], own?: DeckPanelRow[], width?: number, known?: DeckLayers): Promise<void> {
  const { Button, Text, Input, body, config, gridRow, heading, problemRow, textCell, toggle, field, pick, optionRows } = kit
  const wanted = new Set(entries.map(one => one.key))
  // Read once per drawing; a settings file that cannot be read gets no control, as a bad one. The
  // managed file locks a deny rule it holds itself, as a locked /config row. The layers above the
  // user file mark a row they force, or one they make inert (forced.ts).
  const [rows, layers, styles, styleUsed, modeUsed, bypassOff, promptEnv, subagentEnv, pending, held, contextmon] = await Promise.all([
    $.config.list(),
    known ?? readLayers($),
    outputStyles($).catch(() => []),
    settingOverride($, ['outputStyle']).catch(() => undefined),
    settingOverride($, ['permissions', 'defaultMode']).catch(() => undefined),
    bypassDisabled($),
    $.env.get('CLAUDE_CODE_PROMPT_CACHE_TTL').catch(() => undefined),
    $.env.get('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL').catch(() => undefined),
    readPending($).catch(() => new Map<string, never>()),
    // The held rows' values (stored.ts); a stored file that cannot be read shows them unset, and a press says why.
    readHeld($).then(
      one => one ?? {},
      () => ({}),
    ),
    readContextmon($),
  ])
  // The process env's say in the cache rows: a TTL var wins in a note. DISABLE_PROMPT_CACHING is not
  // read from it: Claude copies the settings file's env into its process env and keeps a name the
  // file dropped, so after Off -> 1 hour the process would still say "1" until the next session.
  const procEnv = { CLAUDE_CODE_PROMPT_CACHE_TTL: promptEnv, CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: subagentEnv }
  const { user: settings, managed } = layers
  if (claudeProblem !== '') body.push(problemRow('claude-problem', claudeProblem))
  // In parts, each under its heading, at one label column, each control its own width; a /config row
  // this Claude Code does not list is not drawn.
  const claudeViews = DECK_LIST.filter(
    one => one.section === 'claude' && wanted.has(one.key) && (one.applies !== 'config' || rows.some(row => row.key === one.target)),
  ).map(listed => {
    const entry = withStyles(listed, styles.map(one => one.name))
    const row = rows.find(one => one.key === entry.target)
    const override = entry.target === 'outputStyle' ? styleUsed : entry.applies === 'permissionMode' ? modeUsed : undefined
    if (entry.applies === undefined) return { entry, row, view: deckRow(entry, config.values[entry.key]), current: config.values[entry.key] }
    if (entry.hold !== undefined) return { entry, row, view: heldRow(entry, row, held, layers.wrapper !== undefined, config.values['plugins.launchWrapper'] !== false), current: heldCurrent(entry, held) }
    return { entry, row, view: claudeRow(entry, row, settings, managed, override, bypassOff, procEnv), current: claudeCurrent(entry, row, settings, managed) }
  })
  const claudeWidth = width ?? labelWidth([...claudeViews.map(one => one.view.label), ...(own ?? []).map(one => one.label), CONTEXTMON_LABEL])
  // The contextmon row ends the Compaction part: a button that runs /contextmon, or the note that says why not.
  const contextmonNote = contextmon.plugin === undefined ? ROW_NOTES.noContextmon : pluginSetOff(contextmon.plugin, layers) ? ROW_NOTES.contextmonOff : undefined
  const contextmonRow = (): void => void body.push(
    gridRow('contextmon', CONTEXTMON_LABEL, claudeWidth,
      contextmonNote === undefined ? actionCell({ Button, Text }, 'open-contextmon', CONTEXTMON_BUTTON, CONTEXTMON_BUTTON.length, () => void openContextmon($)) : textCell('', claudeWidth),
      contextmonNote ?? 'opens the /contextmon pane'),
  )
  if (own !== undefined) drawParts(kit, own, claudeWidth)
  const about = styleAbout(styles)
  let part: string | undefined
  for (const { entry, row, view, current } of claudeViews) {
    if (entry.part !== part && entry.part !== undefined) {
      if (part === 'Compaction') contextmonRow()
      body.push(heading(`head-claude-${entry.part}`, entry.part))
      const partNote = PART_NOTES[entry.part]
      if (partNote !== undefined) body.push(
        <Text key={`note-claude-${entry.part}`} dimColor wrap="truncate-end">
          {partNote}
        </Text>,
      )
    }
    part = entry.part
    // The hint column: the row's state note when it has one (a lock, an override), else a scope
    // that forces it or makes it inert, else its hint; a row some live session must restart for
    // shows the mark there instead. A held row's note (next session) gives way to a scope that forces it.
    const hint = entry.hold !== undefined ? (forcedNote(entry, layers) ?? view.note) : view.note !== '' ? view.note : (forcedNote(entry, layers) ?? inertNote(entry, layers) ?? entry.hint ?? '')
    const waits = pending.get(entry.key)
    const mark = waits === undefined ? undefined : pendingHint(waits)
    if (view.control === 'toggle') {
      body.push(gridRow(entry.key, view.label, claudeWidth, toggle(`set-${entry.key}`, view.shown === 'On', () => pressClaude($, entry, nextClaudeValue(view, current))), hint, mark))
    } else if (view.control === 'step') {
      body.push(gridRow(entry.key, view.label, claudeWidth, pick(entry.key, view.shown, claudeWidth), hint, mark))
      // The open list: one row per option in the value's column, its description in the hint's;
      // a pick applies it. An unset Output style is Claude's default style.
      const style = entry.target === 'outputStyle'
      optionRows(entry.key, optionList(view, style ? (current ?? 'default') : current, style ? about : {}), claudeWidth, value => pressClaude($, entry, value))
    } else if (view.control === 'input' && Input !== undefined) {
      body.push(
        gridRow(
          entry.key,
          view.label,
          claudeWidth,
          editing !== entry.key ? (
            field(`edit-${entry.key}`, view.shown, claudeWidth, () => void openField($, entry.key))
          ) : (
            <Input
              key={inputKey(`set-${entry.key}`)}
              value={String(current ?? '')}
              placeholder="not set"
              onSubmit={value => {
                submitted(`set-${entry.key}`)
                closeField($, entry.key)
                // An env text (a size, a list): the trimmed text, or empty to remove the name.
                if (entry.applies === 'env' && entry.type === 'text') return pressClaude($, entry, value.trim())
                // An env number: digits (outside the bounds clamped to the nearest), or empty to
                // remove the name; anything else writes nothing.
                if (entry.applies === 'env') {
                  const typed = envNumberInput(value, entry.min, entry.max)
                  if (typed !== null) return pressClaude($, entry, typed)
                  claudeProblem = `${entry.label}: "${value}" is not a whole number: digits only, or empty to remove it`
                } else if (entry.type === 'number') {
                  // A settings number: a whole number (outside the bounds clamped to the nearest), or empty to remove the key.
                  const typed = numberInput(value, entry.min, entry.max)
                  if (typed !== undefined) return pressClaude($, entry, typed)
                  claudeProblem = `"${value}" is not a whole number`
                } else {
                  return pressClaude($, entry, row?.kind === 'number' ? Number(value) : value)
                }
                bump($, 'panel')
              }}
            />
          ),
          hint,
          mark,
        ),
      )
    } else {
      // No control, or an input on a surface without one: the value as text, in the control column.
      body.push(gridRow(entry.key, view.label, claudeWidth, textCell(view.shown, claudeWidth), hint, mark))
    }
  }
  if (part === 'Compaction') contextmonRow()
}

/** The claude, agents and economy tabs' rows (`chosen`, one of them). */
export async function drawClaude($: EngineInterface, kit: Kit, chosen: string): Promise<void> {
  const { Box, Button, Text, body, config, heading, problemRow, optionRows } = kit
  if (chosen === 'claude') await drawClaudeRows($, kit, DECK_LIST.filter(one => one.section === 'claude' && !ECONOMY_PARTS.includes(one.part ?? '') && !AGENTS_PARTS.includes(one.part ?? '') && !LAYOUT_PARTS.includes(one.part ?? '')))
  if (chosen === 'agents') {
    const rules = config.values['agents.rules'] as Record<string, DeckAgentRule>
    const files = agentFiles()
    const types = agentTypes(rules, files)
    // A button draws `[ <label> ]`, i.e. label width + 4; the row's gap={1} adds one space
    // between cells, so each header title is padded to label + 5 after one space past the
    // name column, which puts every title on its button's opening bracket. A model or effort
    // pick's label is its column and ` ▾`, two more.
    const agentsWidth = labelWidth([...types.map(type => agentName(type, files.get(type))), AGENTS_HEAD])
    // The main agent's rows first, under their heading, on the agent table's label column
    // (one grid per tab); the claude tab's drawing code draws and edits them.
    await drawClaudeRows($, kit, DECK_LIST.filter(one => one.section === 'claude' && AGENTS_PARTS.includes(one.part ?? '')), undefined, agentsWidth)
    body.push(
      <Text key="agents-note" dimColor wrap="truncate-end">
        {AGENTS_NOTE}
      </Text>,
      <Text key="agents-legend" dimColor wrap="truncate-end">
        {AGENTS_LEGEND}
      </Text>,
      <Text key="agents-steps" dimColor wrap="truncate-end">
        {AGENTS_STEPS_NOTE}
      </Text>,
    )
    if (types.some(type => ruleOnly(type, files)))
      body.push(
        <Text key="agents-remove" dimColor wrap="truncate-end">
          {AGENTS_REMOVE_NOTE}
        </Text>,
      )
    body.push(
      <Text key="agents-head">
        {fit(AGENTS_HEAD, agentsWidth) +
          ' ' +
          'Model'.padEnd(AGENT_COLUMNS.model + 7) +
          'Apply'.padEnd(AGENT_COLUMNS.apply + 5) +
          'Effort'.padEnd(AGENT_COLUMNS.effort + 7) +
          'Apply'}
      </Text>,
    )
    // A model or effort pick opens its list under the row, in its own column; an Apply press flips
    // `if unset` and `always` (a toggle's two words do not fit the table).
    const els = { Button, Text }
    const open = (key: string) => () => {
      toggleList(key)
      bump($, 'panel')
    }
    const shownAs = (value: string): string => value || 'default'
    // An agent's row, then its open list: model options under the Model column, effort ones under Effort.
    const agentRow = (type: string): void => {
      const rule = ruleOf(rules, type)
      const cells = agentCells(rule, pickerList())
      body.push(
        <Box key={`agent-${type}`} flexDirection="row" gap={1}>
          {/* A row with only a rule has no role file to show, so its name gives 6 columns to the x button. */}
          {ruleOnly(type, files)
            ? [<Text key="name">{fit(type, agentsWidth - 6)}</Text>, actionCell(els, `agent-remove-${type}`, 'x', 1, () => removeAgent($, type))]
            : [<Text key="name">{fit(agentName(type, files.get(type)), agentsWidth)}</Text>]}
          {pickCell(els, `agent-model-${type}`, cells.model, AGENT_COLUMNS.model + 2, open(`agent-model-${type}`))}
          {actionCell(els, `agent-force-model-${type}`, cells.modelApply, AGENT_COLUMNS.apply, () => pressAgent($, type, one => ({ ...one, forceModel: one.forceModel !== true }), true))}
          {pickCell(els, `agent-effort-${type}`, cells.effort, AGENT_COLUMNS.effort + 2, open(`agent-effort-${type}`))}
          {actionCell(els, `agent-force-effort-${type}`, cells.effortApply, AGENT_COLUMNS.apply, () => pressAgent($, type, one => ({ ...one, forceEffort: one.forceEffort !== true })))}
        </Box>,
      )
      optionRows(`agent-model-${type}`, markedChoices(modelChoices(pickerList()), rule.model ?? ''), agentsWidth, value => pressAgent($, type, one => ({ ...one, model: value }), true))
      optionRows(`agent-effort-${type}`, marked(EFFORT_CHOICES, rule.effort ?? '', shownAs), agentsWidth + AGENT_COLUMNS.model + 7 + AGENT_COLUMNS.apply + 5, value => pressAgent($, type, one => ({ ...one, effort: value })))
    }
    // All types first, under its own heading; then one heading per section.
    body.push(heading('head-agents-all-types', 'Sub-agents: All types'))
    agentRow('*')
    for (const group of agentGroups(types)) {
      body.push(heading(`head-agents-${group.heading}`, group.heading))
      group.types.forEach(agentRow)
    }
  }
  if (chosen === 'economy') {
    body.push(heading('head-economy', 'Economy'))
    body.push(
      <Text key="economy-note" dimColor wrap="truncate-end">
        {ECONOMY_NOTE}
      </Text>,
    )
    const economyRows = rowsOf(DECK_LIST, config.values, 'economy')
    // The claude section's model, compaction and tool-output rows, the claude tab's drawing code,
    // each part under its heading (they write settings.json and env, not deck config); the deck
    // rows draw first, on one grid with the claude ones.
    // A failed claude read must not take deck's own rows down: they draw alone, with the error.
    const before = body.length
    await drawClaudeRows(
      $,
      kit,
      DECK_LIST.filter(one => one.section === 'claude' && ECONOMY_PARTS.includes(one.part ?? '')),
      economyRows,
    ).catch((err: unknown) => {
      body.length = before
      drawParts(kit, economyRows, labelWidth(economyRows.map(one => one.label)))
      body.push(problemRow('economy-claude-problem', `Claude's settings rows: ${err}`))
    })
  }
}
