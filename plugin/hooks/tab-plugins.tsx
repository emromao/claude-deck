// The plugins tab: its Ponytail part (only with ponytail installed) from ponytail's files
// (ponytail-config.ts), its rules parts (Coding rules, Peer messages) from deck's rule files in
// ~/.claude/rules (rules.ts), and its plugins, skills, MCP servers, Recommended and Mods parts
// from Claude's files and deck's fixed lists (plugins.ts).
import type { EngineInterface } from 'claude-code'

import { ROW_NOTES } from './claude'
import { saveSetting } from './config'
import { readFileLayers } from './forced'
import { cut, labelWidth, NOTE_MAX } from './grid'
import { DECK_LIST } from './list'
import { marked, pressThen } from './panel-kit'
import type { Kit } from './panel-kit'
import { managedDenies, mcpDenied, mcpjsonOn, mergeMcpDenied, mergeMcpjson, mergePlugin, MODS, pluginDecider, pluginOn, readPluginsTab, RECOMMENDED, recommendedState, setUserSkill, skillState, writeMerged } from './plugins'
import type { Recommended, SkillState } from './plugins'
import { readPonytail, setPonytail } from './ponytail-config'
import { filesOf, rulesOn, writeRules } from './rules'
import type { DeckSetting } from '../types'

// The plugins section's red row: the last write's failure; '' after a good one.
let pluginsProblem = ''
// Ponytail's state, read once per tab choice and again after a ponytail press (undefined: read it at the next drawing).
let ponytailKept: Promise<{ installed: boolean; band: boolean; effort: string }> | undefined

/** A tab choice reads ponytail's files again. */
export function clearPlugins(): void {
  ponytailKept = undefined
}
// A plugins-tab row's red line under it: its last press's failure, gone after a good one.
const pluginRowProblems = new Map<string, string>()
// The plugins tab's part notes, and a skill's three states as its step row names them.
export const PLUGINS_NOTE = 'New sessions only.'
export const MCP_NOTE = 'New sessions only; a managed denylist wins.'
export const SKILLS_NOTE = 'Plugin skills follow their plugin: turn it Off in Plugins.'
export const WRAPPER_NOTE = 'bin/claude: the held rows and Frame hold need it; applies at the next launch.'
export const RULES_NOTES: Readonly<Record<string, string>> = {
  'plugins.codingRules': 'coding.md and shell-scripts.md; each loads when Claude reads a matching file.',
  'plugins.peerMessages': 'deck-peer-messages.md; no paths front matter, so Claude loads it in every session.',
  'plugins.consultRule': 'deck-consult.md; no paths front matter, so Claude loads it in every session.',
}
export const SKILL_STATES: readonly { state: SkillState; label: string }[] = [
  { state: 'on', label: 'On' },
  { state: 'name-only', label: 'Name only' },
  { state: 'off', label: 'Off' },
]

/** Sets one ponytail row, then redraws; its failure shows in the plugins section's red row. */
function pressPlugin($: EngineInterface, entry: DeckSetting, value: boolean | string): void {
  pressThen($, () => setPonytail($, entry, value).finally(clearPlugins), text => (pluginsProblem = text))
}

/** Runs one plugins-tab row's write, then redraws; its failure shows under that row. */
function pressRow($: EngineInterface, key: string, write: () => Promise<void>): void {
  pressThen($, write, text => void (text === '' ? pluginRowProblems.delete(key) : pluginRowProblems.set(key, text)))
}

/** The plugins tab's rows; ponytail's part only with ponytail installed, its state the one kept (ponytailKept). */
export async function drawPlugins($: EngineInterface, kit: Kit): Promise<void> {
  const { Box, Text, body, config, gridRow, heading, problemRow, textCell, toggle, pick, optionRows } = kit
  const ponytail = await (ponytailKept ??= readPonytail($).catch(() => ({ installed: false, band: true, effort: 'full' })))
  if (pluginsProblem !== '') body.push(problemRow('plugins-problem', pluginsProblem))
  // Ponytail, the rules parts (Coding rules, Peer messages), Recommended, Mods, Plugins, Skills and MCP servers: read once per drawing, before
  // any row, so the whole tab draws at one label column; a missing file or folder is an empty part.
  const pluginEntries = ponytail.installed ? DECK_LIST.filter(one => one.section === 'plugins' && one.applies === 'ponytail') : []
  const ruleEntries = DECK_LIST.filter(one => one.section === 'plugins' && one.applies === 'rules')
  const [layers, tab, ...ruleLives] = await Promise.all([
    readFileLayers($),
    readPluginsTab($).catch(() => undefined),
    ...ruleEntries.map(entry => rulesOn($, filesOf(entry.key)).catch(() => false)),
  ])
  const { user: settings, managed } = layers
  const servers = [...(tab?.userServers ?? []), ...(tab?.projectServers ?? [])]
  const wrapperEntry = DECK_LIST.find(one => one.key === 'plugins.launchWrapper')!
  const width = labelWidth([
    wrapperEntry.label,
    ...pluginEntries.map(one => one.label),
    ...ruleEntries.map(one => one.label),
    ...[...RECOMMENDED, ...MODS].map(one => one.label),
    ...(tab?.plugins ?? []).map(one => one.name),
    ...(tab?.userSkills ?? []).map(one => one.name),
    ...servers,
  ])
  const note = (key: string, text: string): void => {
    body.push(
      <Text key={key} dimColor wrap="truncate-end">
        {cut(text, NOTE_MAX)}
      </Text>,
    )
  }
  const problem = (key: string): void => {
    const why = pluginRowProblems.get(key)
    if (why !== undefined) body.push(problemRow(`problem-${key}`, why))
  }
  // A switch, or a ▾ choice whose list opens under it, each part under its heading.
  let part: string | undefined
  for (const entry of pluginEntries) {
    if (entry.part !== part && entry.part !== undefined) body.push(heading(`head-plugins-${entry.part}`, entry.part))
    part = entry.part
    if (entry.target === 'band') {
      body.push(gridRow(entry.key, entry.label, width, toggle(`set-${entry.key}`, ponytail.band, () => pressPlugin($, entry, !ponytail.band)), entry.hint ?? ''))
      continue
    }
    body.push(gridRow(entry.key, entry.label, width, pick(entry.key, ponytail.effort, width), entry.hint ?? ''))
    optionRows(entry.key, marked(entry.choices ?? [], ponytail.effort), width, choice => pressPlugin($, entry, choice))
  }
  // An On/Off row: a switch (its two `words`), or the value as text with a note when `press` is absent
  // (locked). A server /mcp turned off in this project (`offHere`) says so after its switch, the way
  // back in the hint; a locked row keeps its note.
  const onOff = (key: string, label: string, isOn: boolean, press: (() => Promise<void>) | undefined, hint: string, words?: readonly [string, string], offHere = false): void => {
    if (press === undefined) body.push(gridRow(key, label, width, textCell(isOn ? 'On' : 'Off', width), hint))
    else {
      const control = toggle(`set-${key}`, isOn, () => pressRow($, key, press), words)
      const withNote = (
        <Box flexDirection="row">
          {control}
          <Text dimColor>{' off in /mcp'}</Text>
        </Box>
      )
      body.push(offHere ? gridRow(key, label, width, withNote, 'turn on in /mcp') : gridRow(key, label, width, control, hint))
    }
    problem(key)
  }
  // A skill's step row: On, Name only or Off, its list opening under it; a pick applies it and closes the list.
  const labelOf = (state: string): string => SKILL_STATES.find(one => one.state === state)!.label
  const step = (key: string, label: string, state: SkillState, apply: (want: SkillState) => Promise<void>): void => {
    body.push(gridRow(key, label, width, pick(key, labelOf(state), width), ''))
    optionRows(key, marked(SKILL_STATES.map(one => one.state), state, labelOf), width, want => pressRow($, key, () => apply(want as SkillState)))
    problem(key)
  }
  // The Launch wrapper switch, deck's own config row: with it off the held rows and Frame hold
  // grey in their tabs, so its row reads the config on every drawing, the way they do.
  const wrapperOn = config.values[wrapperEntry.key] !== false
  body.push(heading('head-plugins-launchWrapper', wrapperEntry.part ?? 'Launch wrapper'))
  note('note-plugins-launchWrapper', WRAPPER_NOTE)
  onOff(wrapperEntry.key, wrapperEntry.label, wrapperOn, () => saveSetting($, wrapperEntry.key, !wrapperOn), wrapperEntry.hint ?? '')
  const overrides = (settings?.skillOverrides ?? {}) as Record<string, unknown>
  // The rules parts, with or without ponytail: each row's value is its files', read on every
  // drawing, the way the keybindings rows read theirs; a changed file Off kept shows in red under
  // the row.
  for (const [index, entry] of ruleEntries.entries()) {
    const live = ruleLives[index] ?? false
    body.push(heading(`head-plugins-${entry.key}`, entry.part ?? 'Rules'))
    note(`note-${entry.key}`, RULES_NOTES[entry.key] ?? '')
    onOff(entry.key, entry.label, live, () => writeRules($, !live, filesOf(entry.key)), entry.hint ?? '')
  }
  const drawRecommended = (entries: readonly Recommended[], prefix: string): void => {
    for (const entry of entries) {
      const key = `${prefix}-${entry.key}`
      const state = recommendedState(entry, tab?.plugins ?? [], layers)
      // No hint follows the state, so it takes the room it needs past the control column.
      body.push(gridRow(key, entry.label, width, <Text>{`  ${state.installed ? `Installed, ${state.on ? 'On' : 'Off'}` : 'Not installed'}`}</Text>, ''))
      for (const command of state.commands) note(`${key}-${command}`, `  ${command}`)
    }
  }
  // Recommended and Mods near the top: parts with no buttons are unreachable with the keys at the bottom of a long tab.
  body.push(heading('head-plugins-recommended', 'Recommended'))
  drawRecommended(RECOMMENDED, 'rec')
  body.push(heading('head-plugins-mods', 'Mods'))
  drawRecommended(MODS, 'mod')
  body.push(heading('head-plugins-list', 'Plugins'))
  note('note-plugins-list', PLUGINS_NOTE)
  if (tab === undefined || tab.plugins.length === 0) note('none-plugins', 'No installed plugins.')
  else {
    for (const plugin of tab.plugins) {
      const decided = pluginDecider(plugin, layers)
      const locked = decided?.scope === 'managed'
      // The switch is the user file's value, the one a press writes; a scope above it that names the plugin says so in the hint.
      const isOn = locked ? decided.on : pluginOn(plugin, { user: settings })
      const above = decided !== undefined && decided.scope !== 'user' ? `${decided.on ? 'On' : 'Off'} wins: ${decided.scope}` : undefined
      onOff(`plugin-${plugin.key}`, plugin.name, isOn, locked ? undefined : () => writeMerged($, text => mergePlugin(text, plugin.key, !isOn)), locked ? ROW_NOTES.locked : (above ?? plugin.marketplace))
    }
  }
  body.push(heading('head-plugins-skills', 'Skills'))
  note('note-plugins-skills', SKILLS_NOTE)
  if (tab === undefined || tab.userSkills.length === 0) note('none-skills', 'No user skills.')
  else {
    for (const skill of tab.userSkills) {
      step(`skill-${skill.name}`, skill.name, skillState(skill.place, overrides[skill.name]), want => setUserSkill($, tab.claudeDir, skill.name, skill.place, want))
      if (skill.alsoParked) body.push(problemRow(`also-skill-${skill.name}`, `${skill.name}: also in skills.disabled`))
    }
  }
  body.push(heading('head-plugins-mcp', 'MCP servers'))
  note('note-plugins-mcp', MCP_NOTE)
  if (tab === undefined || tab.userServers.length === 0) note('none-mcp', 'No user MCP servers.')
  for (const name of tab?.userServers ?? []) {
    const locked = managedDenies(managed, name)
    const isOn = !locked && !mcpDenied(settings?.deniedMcpServers, name)
    onOff(`mcp-${name}`, name, isOn, locked ? undefined : () => writeMerged($, text => mergeMcpDenied(text, name, isOn)), locked ? ROW_NOTES.locked : '', ['Allow', 'Block'], tab?.offInProject.has(name))
  }
  if (tab !== undefined && tab.projectServers.length > 0) {
    body.push(
      <Text key="group-mcpjson" bold>
        {'Project (.mcp.json)'}
      </Text>,
    )
    for (const name of tab.projectServers) {
      const locked = managedDenies(managed, name)
      const isOn = !locked && mcpjsonOn(settings, name)
      onOff(`mcpjson-${name}`, name, isOn, locked ? undefined : () => writeMerged($, text => mergeMcpjson(text, name, !isOn)), locked ? ROW_NOTES.locked : '', undefined, tab.offInProject.has(name))
    }
  }
}
