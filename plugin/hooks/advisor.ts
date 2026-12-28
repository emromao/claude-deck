// The prompt advisor (economy row "Prompt advisor"): the first prompt of a new session, or the first
// after /clear, goes to Haiku once before it is sent; on a big mismatch between the task and the
// session's model and effort, one question offers Switch (through the session pin), Keep or Cancel.
// Claude Code refuses /model and /effort inside prompt.submit, so Switch hands the pair to the pin
// (the first request goes out on it) and runs the two commands at that turn's end, for its own display.
import type { EngineInterface, PromptSubmitInput } from 'claude-code'

import type { DeckConfigValues } from '../types'
import { askable } from './cache-guard'
import { MODEL_IDS, withPrevious } from './claude'
import { economyOn, logAction } from './economy'
import { logError } from './health-log'
import { quietSwitch } from './model-block'
import { adviseSwitch, currentPair, familyOf, PIN_ROW } from './pin'
import { writeWhole } from './run'
import { openedForTask } from './run-visible'
import { inFileLock, mergeSetting, parseObject, readSettings } from './settings-file'

const MODELS = ['haiku', 'sonnet', 'opus'] as const
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

/** Haiku's suggestion for the prompt. */
export type Advice = { model: (typeof MODELS)[number]; effort: (typeof EFFORTS)[number] }
/** The session's pair as the advisor judges it: the model family and its effort level, when known. */
export type Now = { family: string; effort?: string }

/** The rubric Haiku answers by. */
export const ADVISOR_SYSTEM = [
  'You pick the Claude model and effort level a coding assistant needs for a task, from its first prompt.',
  'Models: haiku = small, mechanical edits, lookups, renames, short questions; sonnet = everyday coding, bug fixes, features in a few files; opus = hard design, unknown root causes, large refactors, security or concurrency work.',
  'Effort: low = trivial; medium = routine; high = needs care; xhigh = hard and many steps; max = the hardest problems only.',
  'Reply with exactly one line, `model=<haiku|sonnet|opus> effort=<low|medium|high|xhigh|max>`, and nothing else.',
].join('\n')

const capital = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1)

/** Haiku's reply as advice: exactly one line `model=<model> effort=<level>`; anything else is undefined. */
export function parseAdvice(text: string): Advice | undefined {
  const match = /^model=(\w+) effort=(\w+)$/.exec(text.trim().toLowerCase())
  if (match === null) return undefined
  const [, model = '', effort = ''] = match
  return (MODELS as readonly string[]).includes(model) && (EFFORTS as readonly string[]).includes(effort)
    ? { model: model as Advice['model'], effort: effort as Advice['effort'] }
    : undefined
}

/** Whether the advice is a big mismatch: 2 model tiers, or 2 or more effort levels; a family off the ladder never, an unknown effort compares the model only. */
export function bigGap(now: Now, want: Advice): boolean {
  const tier = (MODELS as readonly string[]).indexOf(now.family)
  if (tier < 0) return false
  if (Math.abs(tier - MODELS.indexOf(want.model)) >= 2) return true
  const level = (EFFORTS as readonly string[]).indexOf(now.effort ?? '')
  return level >= 0 && Math.abs(level - EFFORTS.indexOf(want.effort)) >= 2
}

/** The question: the suggestion and the current pair; without the pin, Cancel lets the user switch by hand. */
export function adviceQuestion(now: Now, want: Advice, canSwitch: boolean): string {
  const current = now.effort === undefined ? capital(now.family) : `${capital(now.family)} / ${now.effort}`
  return `This looks like a ${capital(want.model)} / ${want.effort} task (now ${current}). ${canSwitch ? 'Switch?' : 'Cancel to switch by hand?'}`
}

/** Whether a prompt text is worth a check: no shell-mode (`!`) line, no blank text. */
export function checkable(text: string): boolean {
  const trimmed = text.trim()
  return trimmed !== '' && !trimmed.startsWith('!')
}

/** The name a Switch to Haiku sends: Claude Code keeps tool search on for it, and sends every MCP tool schema for claude-haiku-5-5. */
const HAIKU_NAME = 'claude-haiku[1m]'
const CHECK = { model: 'haiku', effort: 'low', maxTokens: 20, timeoutMs: 8000 } as const
const PROMPT_CAP = 4000
const CANCELLED = 'Not sent. Your text is back in the prompt.'

// One check per session: the session id its first typed prompt came in; a /clear seen since the last
// main turn end; the commands a Switch runs at its turn's end.
let seen: string | undefined
let cleared = false
let pending: { model: string; effort: string; context?: string; family: string } | undefined

/** Takes the model-only note for the prompt that just triggered Switch. */
export function switchContext(): string | undefined {
  const context = pending?.context
  if (pending !== undefined) delete pending.context
  return context
}

/** Forgets the sessions seen, a /clear and a pending Switch (a test's fresh process). */
export function resetAdvisor(): void {
  seen = undefined
  cleared = false
  pending = undefined
}

/**
 * register.tsx's session.end: a /clear makes the next session's first prompt a checked one (its
 * transcript holds the /clear, so $.session.turns() is 1 there, not 0). A mod's classic.SessionStart
 * never sees a /clear: a builtin plugin sends it on past the mod.
 */
export function advisorSessionEnd(reason: string): void {
  cleared = reason === 'clear'
}

type Choice = 'switch' | 'keep' | 'cancel' | 'error' | 'pass'

function logCheck($: EngineInterface, choice: Choice, usage?: { input_tokens: number; output_tokens: number }): Promise<void> {
  return logAction($, {
    agent: 'main', feature: 'promptAdvisor', tool: '', before_chars: 0, after_chars: 0, choice,
    ...(usage === undefined ? {} : { in_tokens: usage.input_tokens, out_tokens: usage.output_tokens }),
  })
}

/**
 * For `prompt.submit`: when the row is On, the session's first prompt and the user's own idle Enter,
 * asks Haiku once; on a big mismatch asks Switch, Keep or Cancel (Keep or Cancel without the pin).
 * Switch hands the pair to the pin; Cancel drops the prompt; every failure lets it through. A session an
 * agent opened or prompted in a Herdr terminal gets no check: the agent chose its model, and nobody sits there to answer.
 */
export async function promptAdvisor($: EngineInterface, e: PromptSubmitInput, values: DeckConfigValues): Promise<{ drop: string } | undefined> {
  if (!economyOn(values, 'promptAdvisor') || !askable(e) || !checkable(e.text)) return undefined
  // A new session id: a new session (no prompt before this one), a /clear, or a resume (prompts before).
  const id = await $.session.id()
  if (id === seen) return undefined
  seen = id
  const first = cleared || (await $.session.turns()) === 0
  cleared = false
  if (!first) return undefined
  const engineModel = await $.session.model()
  const pair = await currentPair($, engineModel)
  const family = familyOf(pair.model)
  if (family === undefined || !(MODELS as readonly string[]).includes(family)) return undefined
  if (await openedForTask($, e.text)) return undefined
  const now: Now = { family, ...(pair.effort === undefined ? {} : { effort: pair.effort }) }
  const reply = await $.model
    .complete({ ...CHECK, system: ADVISOR_SYSTEM, prompt: e.text.slice(0, PROMPT_CAP) })
    .catch((err: unknown) => {
      logError($, `deck: the prompt advisor's check: ${err}`)
      return undefined
    })
  const want = reply?.isAnswered === true ? parseAdvice(reply.text) : undefined
  const usage = reply?.isAnswered === true ? reply.usage : undefined
  if (want === undefined) {
    await logCheck($, 'error', usage)
    return undefined
  }
  if (!bigGap(now, want)) {
    await logCheck($, 'pass', usage)
    return undefined
  }
  const canSwitch = values[PIN_ROW] === true
  const options = canSwitch ? ['Switch', 'Keep', 'Cancel'] : ['Keep', 'Cancel']
  const answer = await $.ui.ask(adviceQuestion(now, want, canSwitch), { header: 'Model', options }).catch(() => undefined)
  if (answer === 'Cancel') {
    await logCheck($, 'cancel', usage)
    return { drop: CANCELLED }
  }
  if (answer === 'Switch') {
    // The 1M context stays.
    const tail = /\[1m\]$/i.test(engineModel) ? '[1m]' : ''
    // No version: the alias names another one by Claude Code release.
    const pair = `${capital(want.model)} at effort ${want.effort}`
    // Haiku goes by HAIKU_NAME, never by its id: Claude Code turns tool search off for the id claude-haiku-5-5.
    const model = want.model === 'haiku' ? HAIKU_NAME : `${want.model}${tail}`
    await adviseSwitch($, { model, effort: want.effort })
    pending = {
      model, effort: want.effort, family: want.model,
      context: `deck: from this prompt on, this session runs on ${pair}. The model named in the system prompt is stale until this turn ends.`,
    }
    $.ui.log(`This session runs on ${pair} from this prompt on. This session only.`)
    await logCheck($, 'switch', usage)
    return undefined
  }
  await logCheck($, answer === undefined ? 'error' : 'keep', usage)
  return undefined
}

/**
 * Main's turn end: a /clear before it is used up (a first turn that came another way, such as a
 * skill, has history behind the next prompt). After a Switch, /model and /effort run once, in that
 * order, so Claude Code's own display follows the pin. Their rows still say saved as default:
 * Claude Code 2.1.328 gives a plugin no way to rewrite or hide them (their run returns no text, and
 * deck's own render hooks are skipped as re-entry), so the Switch's own line comes first; the level /effort saves as the model's
 * default for new sessions goes back, so a Switch changes this session alone; with the pin Off by now they would write
 * settings.json, so they are skipped.
 */
export async function advisorTurnDone($: EngineInterface, pinOn: boolean): Promise<void> {
  cleared = false
  const want = pending
  pending = undefined
  if (want === undefined || !pinOn) return
  // The pin sent every request on this model already: the confirm row has no re-read to ask about.
  await quietSwitch(() => $.command.run({ command: 'model', args: want.model })).catch((err: unknown) => logError($, `deck: the prompt advisor's /model: ${err}`))
  // A command deck runs skips deck's own /effort answer, so Claude Code's /effort saves the level.
  // Under the id its release knows: the table's or the one before it.
  const keys = withPrevious(MODEL_IDS[want.family] ?? want.family).map(id => `modelSettings.${id}.effortLevel`)
  const before = await Promise.all(keys.map(key => savedAt($, key)))
  await $.command.run({ command: 'effort', args: want.effort }).catch((err: unknown) => logError($, `deck: the prompt advisor's /effort: ${err}`))
  for (const [i, key] of keys.entries()) await putBack($, key, before[i], want.effort).catch((err: unknown) => logError($, `deck: the prompt advisor's effort restore: ${err}`))
}

/** The settings.json value at a dotted key path; undefined when unset or the file is no JSON object. */
async function savedAt($: EngineInterface, key: string): Promise<unknown> {
  let node: unknown = parseObject((await readSettings($)).text)
  for (const part of key.split('.')) node = typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[part] : undefined
  return node
}

/** `key` back at `was` (undefined removes it), only while it holds what /effort wrote: another value is another session's and stays. */
async function putBack($: EngineInterface, key: string, was: unknown, wrote: string): Promise<void> {
  await inFileLock($, async mine => {
    const now = await savedAt($, key)
    if (now !== wrote || now === was) return
    const { path, text } = await readSettings($)
    const merged = mergeSetting(text, key, was)
    if (merged !== undefined) await writeWhole($, path, merged, mine)
  })
}
