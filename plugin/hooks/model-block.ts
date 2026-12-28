// The claude rows "Block fast mode", "Block opusplan" and "Confirm switch": fast mode bills a higher rate, and opusplan
// switches main between Opus and Sonnet at each plan mode change, each switch a prompt-cache rebuild.
// Registered before the pin, so a refused /fast or /model never reaches the pin's own hooks; the
// engine takes one unmatched turn.step and PreModelSwitch hook, so the pin's call blockStep and blockSwitch.
// The mod API has no per-session route to fast mode (turn.step carries no speed), so at each start
// the row sets `fastMode` in settings.json off for every session; the engine reapplies it from the file.
// It also keeps CLAUDE_CODE_DISABLE_FAST_MODE=1 in that file's `env` (deck's own, marked), which Claude Code reads
// at launch, so the wrapper and a direct headless run on the same config dir start with fast mode off.
// A switch away from a warm cache re-reads the whole history, so the confirm row has the engine ask first.
import { atom, read } from 'claude-code'
import type { EngineInterface, On, TurnStepInput } from 'claude-code'

import { configWarning, DEFAULT_CONFIG, isObject, saveSettingStrict, storedValue, watchConfig } from './config'
import { logAction } from './economy'
import { logError } from './health-log'
import { writeWhole } from './run'
import { inFileLock, mergeEnv, mergeSetting, parseObject, parseWritable, readSettings } from './settings-file'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)
const FAST_ROW = 'claude.blockFast'
const OPUSPLAN_ROW = 'claude.blockOpusplan'
const CONFIRM_ROW = 'claude.confirmModelSwitch'

export const FAST_LINE = 'Fast mode stays off: the deck row "Block fast mode" blocks it.'
export const OPUSPLAN_LINE = 'opusplan stays off: the deck row "Block opusplan" blocks it.'

/** Whether a /fast argument would turn fast mode on or toggle it: all but `off`. */
export function fastRefused(args: string): boolean {
  return args.trim().toLowerCase() !== 'off'
}

/** Whether a model name is the opusplan alias, in any case, with or without a `[1m]` tail. */
export function isOpusplan(model: unknown): boolean {
  return typeof model === 'string' && /^opusplan(\[1m\])?$/i.test(model.trim())
}

/** The deny line of a /config change the On rows block: the Fast mode row turned on, the Model row set to opusplan. */
export function configDeny(key: string, value: unknown, on: { fast: boolean; opusplan: boolean }): string | undefined {
  if (on.fast && key === 'fast' && value === true) return FAST_LINE
  if (on.opusplan && key === 'model' && isOpusplan(value)) return OPUSPLAN_LINE
  return undefined
}

/** The model a main step on opusplan goes out on: Sonnet (the model opusplan runs outside plan mode, the 1M tail kept) for a step that is no Sonnet; else undefined. */
export function outsidePlan(session: string, step: string): string | undefined {
  if (!isOpusplan(session) || /sonnet/i.test(step)) return undefined
  return /\[1m\]$/i.test(session.trim()) ? 'sonnet[1m]' : 'sonnet'
}

/** The rows' values; off on a config that cannot be read (fail open). */
function rows($: EngineInterface): Promise<{ fast: boolean; opusplan: boolean; confirm: boolean }> {
  return read($, CONFIG).then(
    ({ values }) => ({ fast: values[FAST_ROW] === true, opusplan: values[OPUSPLAN_ROW] === true, confirm: values[CONFIRM_ROW] === true }),
    () => ({ fast: false, opusplan: false, confirm: false }),
  )
}

let quiet = 0

/**
 * Runs `fn` with the confirm off: for deck's own /model that only brings Claude Code's display to a
 * model the pin already sends (the prompt advisor's Switch). It also answers allow to keep Claude Code's own cache dialog shut.
 */
export async function quietSwitch<T>(fn: () => Promise<T>): Promise<T> {
  quiet++
  try {
    return await fn()
  } finally {
    quiet--
  }
}

/** The fields of a PreModelSwitch input the confirm reads. */
export type SwitchInput = { from_model: string; to_model: string; source: string; context_tokens: number }

/**
 * The reason of the confirm dialog for a user's switch to another model in a session with context, else
 * undefined; sdk has no one to ask. prompt_cache_warm is skipped: Claude Code's own warm-cache dialog
 * stayed shut on a switch during a running response (2.1.325), and that switch re-read 100k tokens.
 */
export function switchAsk(e: SwitchInput): string | undefined {
  if (quiet > 0 || e.source === 'sdk' || !(e.context_tokens > 0) || e.from_model === e.to_model) return undefined
  return `deck row "Confirm switch": this session holds ${Math.max(1, Math.round(e.context_tokens / 1000))}k tokens on ${e.from_model}; the next request re-reads them all on ${e.to_model}.`
}

let inModelCommand = 0

/** Runs a /model command's `next` with the mark on: its picker's switch runs inside it (the command stays open until the picker closes). */
export async function modelCommand<T>(fn: () => Promise<T>): Promise<T> {
  inModelCommand++
  try {
    return await fn()
  } finally {
    inModelCommand--
  }
}

export const SWITCH_NO_LINE = 'deck row "Confirm switch": the switch was cancelled, the model stays.'

type SwitchDecision = { permissionDecision: 'allow' | 'ask' | 'deny'; permissionDecisionReason?: string }

/** The decision for an answer of the confirm dialog: allow on the yes label, else deny (No, Other text, or dismissed). */
export function switchDecision(answer: string | undefined, yes: string): SwitchDecision {
  return answer === yes ? { permissionDecision: 'allow' } : { permissionDecision: 'deny', permissionDecisionReason: SWITCH_NO_LINE }
}

/**
 * A quiet switch allows; a switch the confirm row asks about allows or denies after a dialog; else undefined. Each route takes the
 * dialog that draws there (2.1.328), and both pickers report source `picker`: inside /model the hook `ask`
 * (deck's own dialog never draws under "Running PreModelSwitch hooks"); the quick picker gets deck's own
 * (it reads a hook `ask` as a block: "(use /model to confirm)").
 */
export async function confirmSwitch($: EngineInterface, e: SwitchInput): Promise<SwitchDecision | undefined> {
  // The pin already sends this model; Claude Code skips its own cache dialog only if every PreModelSwitch hook answers allow.
  if (quiet > 0) return { permissionDecision: 'allow' }
  const reason = switchAsk(e)
  if (reason === undefined || !(await rows($)).confirm) return undefined
  if (e.source !== 'picker' || inModelCommand > 0) {
    logBlock($, 'confirmModelSwitch', 'PreModelSwitch')
    return { permissionDecision: 'ask', permissionDecisionReason: reason }
  }
  // The quick picker runs PreModelSwitch twice for one switch (the session mode and plan mode, ~30 ms
  // apart): the calls that start within SHARE_MS share the first call's dialog and answer.
  const now = await $.clock.now()
  if (shared !== undefined && shared.from === e.from_model && shared.to === e.to_model && now - shared.at < SHARE_MS) return shared.decision
  // Once a switch: the call that shares the dialog is the same switch.
  logBlock($, 'confirmModelSwitch', 'PreModelSwitch')
  const yes = `Yes, switch to ${e.to_model}`
  const decision = $.ui.ask(`${reason} Switch model?`, { header: 'Model', options: [yes, `No, stay on ${e.from_model}`] }).then(
    answer => switchDecision(answer, yes),
    () => switchDecision(undefined, yes),
  )
  shared = { at: now, from: e.from_model, to: e.to_model, decision }
  return decision
}

const SHARE_MS = 2000
let shared: { at: number; from: string; to: string; decision: Promise<SwitchDecision> } | undefined

function logBlock($: EngineInterface, feature: 'blockFast' | 'blockOpusplan' | 'confirmModelSwitch', tool: string): void {
  void logAction($, { agent: 'main', feature, tool, before_chars: 0, after_chars: 0 })
}

/** A model switch to opusplan (the picker, the SDK, a /model or /config route the hooks below did not see): its deny, else undefined. */
export async function blockSwitch($: EngineInterface, requested: string | null): Promise<{ permissionDecision: 'deny'; permissionDecisionReason: string } | undefined> {
  if (!isOpusplan(requested) || !(await rows($)).opusplan) return undefined
  logBlock($, 'blockOpusplan', 'PreModelSwitch')
  return { permissionDecision: 'deny', permissionDecisionReason: OPUSPLAN_LINE }
}

/** A main step of a session started on opusplan goes out on Sonnet, plan mode too; a throw leaves the step as it came. */
export async function blockStep($: EngineInterface, e: TurnStepInput): Promise<TurnStepInput> {
  if (e.agentId !== undefined || !(await rows($)).opusplan) return e
  const model = await $.session.model().then(
    session => outsidePlan(session, e.model),
    (err: unknown) => {
      logError($, `deck: the opusplan block: ${err}`)
      return undefined
    },
  )
  if (model === undefined) return e
  logBlock($, 'blockOpusplan', 'turn.step')
  return { ...e, model }
}

/** With the row On, `fastMode: true` in settings.json becomes false in the locked queue, every other key kept, and one ui.log line says so; else nothing is written. */
export async function fastOffAtStart($: EngineInterface, on: boolean): Promise<void> {
  // Read before the lock: a start with nothing to write never waits on another session's lock.
  if (!on || parseObject((await readSettings($)).text)?.fastMode !== true) return
  const changed = await inFileLock($, async mine => {
    const { path, text } = await readSettings($)
    if (parseObject(text)?.fastMode !== true) return false
    const merged = mergeSetting(text, 'fastMode', false)
    if (merged === undefined) return false
    await writeWhole($, path, merged, mine)
    return true
  })
  if (changed) $.ui.log('deck: fast mode set off in settings.json: the deck row "Block fast mode" is On')
}

export const FAST_ENV = 'CLAUDE_CODE_DISABLE_FAST_MODE'
// deck's config key: true while FAST_ENV in settings.json `env` is the "1" deck wrote.
export const FAST_ENV_WRITTEN = 'claude.blockFast.envWritten'

/** fastEnv's step for the settings text: write "1" where unset (On), remove deck's own "1" or drop a stale mark (Off); a file or env that is no JSON object (env null too), or a file deck cannot write back (parseWritable), gets none. */
function fastEnvStep(text: string | undefined, on: boolean, owned: boolean): 'write' | 'remove' | 'disown' | undefined {
  const settings = parseWritable(text)
  const env = settings?.env === undefined ? {} : settings.env
  if (settings === undefined || !isObject(env)) return undefined
  if (on) return env[FAST_ENV] === undefined ? 'write' : undefined
  if (!owned) return undefined
  return env[FAST_ENV] === '1' ? 'remove' : 'disown'
}

/**
 * Reconciles FAST_ENV in settings.json `env` with the row in the locked queue: On writes "1" where the name is
 * unset and marks it deck's (marked before the write, taken back when the write did not land); Off removes it only
 * while marked and still "1". A name the user set, or changed since, stays, every other key and name too.
 */
export async function fastEnv($: EngineInterface, on: boolean): Promise<void> {
  const owned = async () => (await storedValue($, FAST_ENV_WRITTEN)) === true
  // Read before the lock, as fastOffAtStart: nothing to do never waits on another session's lock.
  if (fastEnvStep((await readSettings($)).text, on, await owned()) === undefined) return
  await inFileLock($, async mine => {
    // A config deck would not save without a warning (no JSON object, a number it cannot write back) leaves both files.
    const warning = await configWarning($)
    if (warning !== '') throw new Error(`${warning}: an automatic save leaves it`)
    const { path, text } = await readSettings($)
    const step = fastEnvStep(text, on, await owned())
    if (step === 'disown') await saveSettingStrict($, FAST_ENV_WRITTEN, undefined)
    if (step !== 'write' && step !== 'remove') return
    const merged = mergeEnv(text, FAST_ENV, step === 'write' ? '1' : undefined)
    if (merged === undefined) return
    // Strict: a deck config that turned invalid since is kept, and settings.json is not written unmarked.
    if (step === 'write') await saveSettingStrict($, FAST_ENV_WRITTEN, true)
    await writeWhole($, path, merged, mine).catch(async (err: unknown) => {
      // A run timeout can fire after the rename landed: only a file read back without the "1" frees the mark;
      // one that cannot be read, or read as an object, may hold deck's "1", so the mark stays for the next run.
      const now = await $.fs.read(path).then(parseObject, () => undefined)
      const env = now?.env === undefined ? {} : now.env
      if (now !== undefined && isObject(env) && env[FAST_ENV] !== '1') await saveSettingStrict($, FAST_ENV_WRITTEN, undefined)
      throw err
    })
    if (step === 'remove') await saveSettingStrict($, FAST_ENV_WRITTEN, undefined)
  })
}

// The row's value this process last reconciled, the one last asked for, and the chain that runs them one at a time.
let fastSeen: boolean | undefined
let fastWanted: boolean | undefined
let fastChain: Promise<void> = Promise.resolve()

/** Reconciles the latest asked-for value after every earlier run: an Off, then an On while the Off still checks, ends On. */
function fastEnvLogged($: EngineInterface, on: boolean): Promise<void> {
  fastWanted = on
  fastChain = fastChain.then(async () => {
    if (fastWanted === undefined || fastWanted === fastSeen) return
    // A config that loads with a warning gives the rows their defaults, no user's choice: nothing is reconciled.
    if ((await configWarning($).catch((err: unknown) => String(err))) !== '') return
    // Read after the check: a value asked for meanwhile is the one that counts.
    const want = fastWanted
    if (want === fastSeen) return
    fastSeen = want
    await fastEnv($, want).catch((err: unknown) => logError($, `deck: the fast mode env: ${err}`))
  })
  return fastChain
}

/** The session start's step: fastOffAtStart and fastEnv with the row's value, then fastEnv at each change of the row; a failure is logged, the start goes on. */
export async function blockFastAtStart($: EngineInterface): Promise<void> {
  // The start reconciles whatever an earlier run left.
  fastSeen = undefined
  watchConfig('block-fast', values => {
    const on = values[FAST_ROW] === true
    if (on !== fastSeen || on !== fastWanted) void fastEnvLogged($, on)
  })
  // A config that cannot be read, or loads with a warning (the rows' defaults), changes nothing.
  const on = await read($, CONFIG).then(({ values, warning }) => (warning === '' ? values[FAST_ROW] === true : undefined), () => undefined)
  if (on === undefined) return
  await fastOffAtStart($, on).catch((err: unknown) => logError($, `deck: the fast mode block at start: ${err}`))
  await fastEnvLogged($, on)
}

export function registerModelBlock(on: On): void {
  on('command.run', { command: 'fast' }, async ($, e, next) => {
    if (!(await rows($)).fast || !fastRefused(e.args)) return next(e)
    logBlock($, 'blockFast', '/fast')
    return { text: FAST_LINE }
  })
  on('command.run', { command: 'model' }, async ($, e, next) => {
    if (!(await rows($)).opusplan || !isOpusplan(e.args)) return modelCommand(() => next(e))
    logBlock($, 'blockOpusplan', '/model')
    return { text: OPUSPLAN_LINE }
  })
  on('config.set', async ($, e, next) => {
    const deny = configDeny(e.key, e.value, await rows($))
    if (deny === undefined) return next(e)
    logBlock($, deny === FAST_LINE ? 'blockFast' : 'blockOpusplan', '/config')
    return { deny }
  })
}
