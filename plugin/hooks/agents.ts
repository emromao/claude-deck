// The agents section: a model and an effort per agent type, each filled (only when the call and the
// agent's own file name none) or forced. Pure functions for an agent file's head block and a spawn's
// decision, then the scan of the agent folders and the workflows' sidecars, the rules' write queue
// and the two hooks that apply the rules: the model at `agent.spawn`, the effort at the `Agent` tool
// call (a spawn carries none).
import { atom, read } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import type { DeckAgentRule } from '../types'
import { claudeDir, DEFAULT_CONFIG, EFFORT_CHOICES, MODEL_CHOICES, saveSettingChange } from './config'
import { logError } from './health-log'
import { isFamilyKey, modelShown, readPicker, resolveModel, type PickerEntry } from './model-picker'
import { agentSpawned } from './pin'

// The choices live in config.ts, whose checks read them; config.ts imports no section module.
export { EFFORT_CHOICES, MODEL_CHOICES }

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

/** Claude Code's own agent types: listed even with no file and no rule. */
export const BUILTIN_AGENTS: readonly string[] = ['general-purpose', 'Explore', 'Plan', 'claude-code-guide', 'statusline-setup']

/** The agents deck builds into `<plugin root>/agents/`: listed even with no file and no rule (D11). */
export const DECK_AGENTS: readonly string[] = ['deck:coder', 'deck:coder-expert', 'deck:coder-security', 'deck:coder-expert-security', 'deck:manager']

/** The security coders' refusal text when the prompt has no filled `Authorization:` line; undefined: the dispatch may run. */
export function authorizationGap(type: string, prompt: unknown): string | undefined {
  if (type !== 'deck:coder-security' && type !== 'deck:coder-expert-security') return undefined
  if (typeof prompt === 'string' && /^\s*Authorization:[ \t]*\S/m.test(prompt)) return undefined
  return `${type} needs an Authorization: line in the prompt, with the owner, the targets and the purpose, for example "Authorization: <owner>, <targets>, <purpose>". Add the line and dispatch again.`
}

/** What an agent's own file names in its head block. */
export type DeckAgentFile = { model?: string; effort?: string }

type DeckAgentRules = Record<string, DeckAgentRule>

// The agent files by type, from the last scan: a project file over a user file of the same name.
let files: ReadonlyMap<string, DeckAgentFile> = new Map()

/**
 * The head block's name, model and effort: only when the first line is `---`, from the `key: value`
 * lines up to the next `---` line (none: no head block); values trimmed, an empty one absent.
 */
export function frontmatter(text: string): { name?: string; model?: string; effort?: string } {
  const lines = text.split(/\r?\n/)
  const end = lines.indexOf('---', 1)
  if (lines[0] !== '---' || end < 0) return {}
  const head: { name?: string; model?: string; effort?: string } = {}
  for (const line of lines.slice(1, end)) {
    const at = line.indexOf(':')
    const key = line.slice(0, at)
    const value = line.slice(at + 1).trim()
    if (at > 0 && value !== '' && (key === 'name' || key === 'model' || key === 'effort')) head[key] = value
  }
  return head
}

/** The type's rule, `{}` when it has none (an own key only: a type named `constructor` is no rule). */
export function ruleOf(rules: DeckAgentRules, type: string): DeckAgentRule {
  return Object.hasOwn(rules, type) ? rules[type]! : {}
}

/** True when the type's row has no source but its rule: no agent file, no workflow step, no built-in. The row goes when its rule goes. */
export function ruleOnly(type: string, files: ReadonlyMap<string, DeckAgentFile>): boolean {
  return type !== '*' && !BUILTIN_AGENTS.includes(type) && !DECK_AGENTS.includes(type) && !files.has(type)
}

/** The rules without the type's rule; the same map when it has none, so nothing is saved. */
export function withoutRule(rules: DeckAgentRules, type: string): DeckAgentRules {
  return Object.hasOwn(rules, type) ? Object.fromEntries(Object.entries(rules).filter(([key]) => key !== type)) : rules
}

/** The type's rule for `field` when it sets one, else All types' (`'*'`), else none; `force` from the same rule. */
export function pick(rules: DeckAgentRules, type: string, field: 'model' | 'effort'): { value: string; force: boolean } | undefined {
  for (const rule of [ruleOf(rules, type), ruleOf(rules, '*')]) {
    const value = rule[field]
    if (value) return { value, force: (field === 'model' ? rule.forceModel : rule.forceEffort) === true }
  }
  return undefined
}

/**
 * The value a rule sets, or undefined for no change: a force sets its value unless the call already
 * names it; a fill sets it only when neither the call (`given`) nor the agent's own file names one.
 */
export function decide(given: string | undefined, file: string | undefined, rule: { value: string; force: boolean } | undefined): string | undefined {
  if (rule === undefined) return undefined
  if (rule.force) return rule.value === given ? undefined : rule.value
  return given === undefined && file === undefined ? rule.value : undefined
}

/** The model a spawn gets from `decide`'s value: none for undefined, a family's newest member (a gap when it has none), any other value as is. */
export function spawnModel(value: string | undefined, picker: readonly PickerEntry[]): { model?: string; gap: boolean } {
  if (value === undefined) return { gap: false }
  const model = resolveModel(value, picker)
  return model === undefined ? { gap: true } : { model, gap: false }
}

/** The refusal text of a spawn whose family rule has no member in the /model list. */
export function familyGap(type: string, value: string, picker: readonly PickerEntry[]): string {
  return `deck: the model family ${modelShown(value, picker)} has no model in the /model list now. Pick another model for ${type} in the deck agents tab.`
}

/** The panel's rows: All types (`'*'`) first, then the built-ins, the files and the rule keys, sorted, once each. */
export function agentTypes(rules: DeckAgentRules, files: ReadonlyMap<string, DeckAgentFile>): string[] {
  const types = new Set([...DECK_AGENTS, ...BUILTIN_AGENTS, ...files.keys(), ...Object.keys(rules)])
  types.delete('*')
  return ['*', ...[...types].sort()]
}

/**
 * The panel's sections below the All types row: each workflow's steps (`<workflow>/<step>`), then the
 * plugin agents (`<plugin>:<agent>`), the built-ins and the custom agents, in `types`' order; an
 * empty section is left out.
 */
export function agentGroups(types: readonly string[]): { heading: string; types: string[] }[] {
  const groups = new Map<string, string[]>()
  const add = (heading: string, type: string): void => void groups.set(heading, [...(groups.get(heading) ?? []), type])
  for (const type of types) if (type.includes('/')) add(`Sub-agents: ${type.slice(0, type.indexOf('/'))}`, type)
  for (const type of types) if (!type.includes('/') && type.includes(':') && !DECK_AGENTS.includes(type)) add('Sub-agents: Plugin', type)
  for (const type of types) if (BUILTIN_AGENTS.includes(type)) add('Sub-agents: Built-in', type)
  for (const type of types) if (DECK_AGENTS.includes(type)) add('Sub-agents: Deck Built-in', type)
  for (const type of types)
    if (type !== '*' && !type.includes('/') && !type.includes(':') && !BUILTIN_AGENTS.includes(type)) add('Sub-agents: Custom', type)
  return [...groups].map(([heading, list]) => ({ heading, types: list }))
}

/** An md line or an agent file that names another model than a deck row's; `line` 0 for an agent file. */
export type ModelConflict = { type: string; path: string; line: number; model: string; deckModel: string; force: boolean }

const MODEL_WORD = /\bmodel\b/i
// A name's own word: a hyphen counts as part of it, so `coder` is not named by `coder-strict`. Type
// names match case-sensitively, so prose `plan` is not the `Plan` type; model names in any case.
const named = (line: string, name: string, flags = ''): boolean =>
  new RegExp(`(?<![\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, flags).test(line)

/**
 * The md lines and agent files that defeat (fill row) or only contradict (force row) each rule with a
 * model: a line with the word model and another model name that names the row's type, or no known
 * type (All types: any type with no own model); an agent file of a covered type whose head names another model.
 */
export function modelConflicts(rules: DeckAgentRules, files: ReadonlyMap<string, DeckAgentFile>, texts: readonly { path: string; text: string }[]): ModelConflict[] {
  const known = agentTypes(rules, files).slice(1)
  const models = MODEL_CHOICES.filter(one => one !== '')
  const lines = texts.flatMap(({ path, text }) =>
    text.split(/\r?\n/).flatMap((line, at) => {
      if (!MODEL_WORD.test(line)) return []
      const types = known.filter(one => named(line, one))
      const carried = new Set(types.flatMap(type => type.toLowerCase().split(/[-:]/)))
      // A model carried by a type's name is not a claim about the other types on the line.
      return [{ path, line: at + 1, models: models.filter(one => named(line, one, 'i') && !carried.has(one)), types }]
    }),
  )
  const found: ModelConflict[] = []
  for (const [type, rule] of Object.entries(rules)) {
    const deckModel = rule.model
    if (!deckModel) continue
    const force = rule.forceModel === true
    const covered = type === '*' ? known.filter(one => !ruleOf(rules, one).model) : [type]
    for (const hit of lines) {
      const model = hit.models.find(one => one !== deckModel)
      if (model !== undefined && (hit.types.length === 0 || hit.types.some(one => covered.includes(one))))
        found.push({ type, path: hit.path, line: hit.line, model, deckModel, force })
    }
    for (const one of covered) {
      const model = files.get(one)?.model
      if (model !== undefined && model !== deckModel) found.push({ type, path: `agent file ${one}`, line: 0, model, deckModel, force })
    }
  }
  return found
}

/** One conflict as `<type>: <path>:<line> says <model>, deck says <deckModel>` (no line for an agent file). */
export function conflictLine(one: ModelConflict): string {
  return `${one.type}: ${one.path}${one.line > 0 ? `:${one.line}` : ''} says ${one.model}, deck says ${one.deckModel}`
}

/** The instruction files a session loads: the claude dir's CLAUDE.md and rules/*.md, the project's two CLAUDE.md; a missing or unreadable one skipped. */
export async function readInstructions($: EngineInterface): Promise<{ path: string; text: string }[]> {
  const [userDir, cwd] = await Promise.all([claudeDir($).catch(() => undefined), $.session.cwd()])
  const paths = [`${cwd}/CLAUDE.md`, `${cwd}/.claude/CLAUDE.md`]
  if (userDir !== undefined) {
    const rules = await $.fs.list(`${userDir}/rules`).catch(() => [])
    paths.unshift(`${userDir}/CLAUDE.md`, ...rules.filter(one => one.name.endsWith('.md') && one.kind !== 'dir').map(one => `${userDir}/rules/${one.name}`))
  }
  const texts = await Promise.all([...new Set(paths)].map(async path => ({ path, text: await $.fs.read(path).catch(() => undefined) })))
  return texts.filter((one): one is { path: string; text: string } => one.text !== undefined)
}

/** The agents table's button labels' widths: a button draws `[ <label> ]`, i.e. width + 4. The model's 21 fills the row to PANEL_COLUMNS (grid.test.ts). */
export const AGENT_COLUMNS = { model: 21, apply: 8, effort: 7 } as const

/** The model as the cell shows it: a longer text loses its head to a leading …, so its version (or `latest`) and its trailing ` (…)` group stay in view. */
function modelCell(shown: string): string {
  const width = AGENT_COLUMNS.model
  return shown.length <= width ? shown : `…${shown.slice(shown.length - width + 1)}`
}

/** One type's row's button texts: the model's label or `default`, the effort or `default`, and `always` or `if unset`, padded to the button widths. */
export function agentCells(rule: DeckAgentRule, picker: readonly PickerEntry[] = []): { model: string; modelApply: string; effort: string; effortApply: string } {
  return {
    model: modelCell(modelShown(rule.model ?? '', picker)).padEnd(AGENT_COLUMNS.model),
    modelApply: (rule.forceModel === true ? 'always' : 'if unset').padEnd(AGENT_COLUMNS.apply),
    effort: (rule.effort || 'default').padEnd(AGENT_COLUMNS.effort),
    effortApply: (rule.forceEffort === true ? 'always' : 'if unset').padEnd(AGENT_COLUMNS.apply),
  }
}

/** The row's name: All types for `'*'`, else the type with its file's model and effort. */
export function agentName(type: string, file: DeckAgentFile | undefined): string {
  return type === '*' ? 'All types' : `${type} (${file?.model ?? '-'}/${file?.effort ?? '-'})`
}

/** The agent files of the last scan, by type. */
export function agentFiles(): ReadonlyMap<string, DeckAgentFile> {
  return files
}

/**
 * Reads the `*.md` files deck built into `<plugin root>/agents`, keyed `deck:<name>`, then the claude
 * dir's agents and the project's .claude/agents (a missing folder is skipped, a file that cannot be
 * read too), each by its head block's name or its file name. Then the workflows' sidecars,
 * `*.agents.json` of the claude dir's workflows then of the project's, the same skip rules (and
 * invalid or non-object JSON skipped too): each own key whose value is an object is one
 * `<workflow>/<step>` row with the workflow's recommended model and effort.
 */
export async function scanAgents($: EngineInterface): Promise<void> {
  const [userDir, cwd] = await Promise.all([claudeDir($).catch(() => undefined), $.session.cwd()])
  const found = new Map<string, DeckAgentFile>()
  // The built-in deck agents, before the user's folder, so a project file of the same name wins.
  for (const entry of await $.fs.list(`${$.plugin.root}/agents`).catch(() => [])) {
    // A symbolic link is `other`.
    if (!entry.name.endsWith('.md') || entry.kind === 'dir') continue
    const text = await $.fs.read(`${$.plugin.root}/agents/${entry.name}`).catch(() => undefined)
    if (text === undefined) continue
    const { name, model, effort } = frontmatter(text)
    found.set(`deck:${name ?? entry.name.slice(0, -'.md'.length)}`, { model, effort })
  }
  // The user's folder first, so a project file of the same name wins.
  for (const dir of [userDir === undefined ? undefined : `${userDir}/agents`, `${cwd}/.claude/agents`]) {
    if (dir === undefined) continue
    for (const entry of await $.fs.list(dir).catch(() => [])) {
      // A symbolic link is `other`.
      if (!entry.name.endsWith('.md') || entry.kind === 'dir') continue
      const text = await $.fs.read(`${dir}/${entry.name}`).catch(() => undefined)
      if (text === undefined) continue
      const { name, model, effort } = frontmatter(text)
      found.set(name ?? entry.name.slice(0, -'.md'.length), { model, effort })
    }
  }
  for (const dir of [userDir === undefined ? undefined : `${userDir}/workflows`, `${cwd}/.claude/workflows`]) {
    if (dir === undefined) continue
    for (const entry of await $.fs.list(dir).catch(() => [])) {
      // A symbolic link is `other`, so only a regular file counts.
      if (!entry.name.endsWith('.agents.json') || entry.kind !== 'file') continue
      const text = await $.fs.read(`${dir}/${entry.name}`).catch(() => undefined)
      if (text === undefined) continue
      let sidecar: unknown
      try {
        sidecar = JSON.parse(text)
      } catch {
        continue
      }
      if (sidecar === null || typeof sidecar !== 'object' || Array.isArray(sidecar)) continue
      const wf = entry.name.slice(0, -'.agents.json'.length)
      for (const [step, value] of Object.entries(sidecar as Record<string, unknown>)) {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
        const fields = value as Record<string, unknown>
        found.set(`${wf}/${step}`, {
          model: typeof fields.model === 'string' && fields.model !== '' ? fields.model : undefined,
          effort: typeof fields.effort === 'string' && fields.effort !== '' ? fields.effort : undefined,
        })
      }
    }
  }
  files = found
}

/**
 * Saves the rules as `change` makes them from the value config.json holds now, re-read inside the
 * config save queue, so each change builds on every save before it, a press's or a spawn's; no write
 * when `change` returns the same map.
 */
export function updateRules($: EngineInterface, change: (rules: DeckAgentRules) => DeckAgentRules): Promise<void> {
  return saveSettingChange($, 'agents.rules', current => change(typeof current === 'object' && current !== null && !Array.isArray(current) ? (current as DeckAgentRules) : {}))
}

/**
 * The level the program that started this session set for all its subagents, in the environment; it wins
 * over the tab's rules, the agent file and the call. Undefined when unset or no value the tab takes.
 */
export async function launchLevel($: EngineInterface, field: 'model' | 'effort'): Promise<string | undefined> {
  // Two calls: the engine loads no module whose $.env.get takes a computed name.
  const value = field === 'model' ? await $.env.get('CLAUDE_DECK_AGENT_MODEL') : await $.env.get('CLAUDE_DECK_AGENT_EFFORT')
  if (!value) return undefined
  return field === 'model' || EFFORT_CHOICES.includes(value) ? value : undefined
}

/** The two hooks: the model at each spawn but a fork's, the effort at each `Agent` call but a fork's; every spawn's levels noted for the pin. */
export function registerAgents(on: On): void {
  on('agent.spawn', async ($, e, next) => {
    if (e.fork) return next(e)
    const type = e.subagentType
    const rules = (await read($, CONFIG)).values['agents.rules'] as DeckAgentRules
    if (!Object.hasOwn(rules, type) && ruleOnly(type, files)) {
      // Every spawned type gets a row in the panel; an empty rule changes no spawn.
      void updateRules($, now => (Object.hasOwn(now, type) ? now : { ...now, [type]: {} })).catch((err: unknown) =>
        logError($, `deck: the agent rules: ${err}`),
      )
    }
    const value = (await launchLevel($, 'model')) ?? decide(e.model, files.get(type)?.model, pick(rules, type, 'model'))
    // The settings file is read only for a family key: an alias or an id needs no picker.
    const picker = value !== undefined && isFamilyKey(value) ? await readPicker($) : []
    const { model, gap } = spawnModel(value, picker)
    if (gap) {
      const text = familyGap(type, value!, picker)
      logError($, text)
      return { deny: text }
    }
    const spawn = model === undefined ? e : { ...e, model }
    const ran = await next(spawn)
    // The pin's note of the agent's own levels, as this tab left the spawn.
    if (ran.deny === undefined && ran.agentId !== undefined) agentSpawned(spawn, ran.agentId, ran.model, files.get(type))
    return ran
  })
  // The call's arguments are the event's own keys (`{ tool, tool_use_id, ...args }`), not an `input` object.
  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    const type = e.subagent_type ?? 'general-purpose'
    if (type === 'fork') return next(e)
    const gap = authorizationGap(type, e.prompt)
    if (gap !== undefined) return { deny: gap }
    const rules = (await read($, CONFIG)).values['agents.rules'] as DeckAgentRules
    const effort = (await launchLevel($, 'effort')) ?? decide(e.effort, files.get(type)?.effort, pick(rules, type, 'effort'))
    // The effort is one of EFFORT_CHOICES (config.ts drops any other), the Agent tool's own values.
    return next(effort === undefined ? e : { ...e, effort: effort as NonNullable<typeof e.effort> })
  })
}
