// The model and effort pin (the claude row "Pin model & effort"): every Claude Code session shares
// ~/.claude/settings.json and reloads it, so one session's /effort or /model moves every other one
// and costs each a prompt-cache rebuild. Here each loop keeps its own pair, sent again on every model
// request (turn.step): main starts on deck's rows, else on what the engine sends first; a subagent on
// its own level (the agents tab, the Agent call, its definition), else on its parent's pin. Only this
// session's own /effort, /model or /fast, typed or run by deck, moves main's pin. deck answers /effort
// itself, so no level reaches settings.json; the model a switch saved there is put back, so neither
// other sessions nor new ones see it. The engine's own move to a fallback model (a refusal, a failed
// request) pauses a loop's model pin, its effort still pinned (fallbackStep, autoSwitched). Main's
// pin is kept per session in <cache dir>/claude-deck/pin/<session>.json (cacheHome), so a resumed
// session gets it back, with a pick no request took yet, so a plugin reload (a fresh process) keeps
// both; the temp sweep drops the old ones (temp-sweep.ts).
import { atom, read } from 'claude-code'
import type { AgentSpawnInput, EngineInterface, On, PromptOrigin, TurnStepInput } from 'claude-code'

import type { DeckAgentFile } from './agents'
import { MODEL_IDS, modelEffortOf, withPrevious } from './claude'
import { cacheHome, DEFAULT_CONFIG, EFFORT_CHOICES, fileId } from './config'
import { logAction } from './economy'
import { logError } from './health-log'
import { blockStep, blockSwitch, confirmSwitch } from './model-block'
import { ensureDir, setAgent, writeWhole } from './run'
import { inFileLock, mergeSetting, parseObject, readSettings } from './settings-file'
import { noteStep } from './spend-guard'
import { setFacts } from './statusline'
import { readHeld, readStored } from './stored'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)
export const PIN_ROW = 'claude.pinModelEffort'

type Effort = TurnStepInput['effort']
/** One loop's model and effort as a request names them. */
export type Pin = { model: string; effort?: Effort }
/** deck's rows a session starts on: the held Model row, the Effort row, an Effort row per family; an unset row is absent. */
export type DeckLevels = { model?: string; effort?: string; family: Record<string, string | undefined> }
/** What a subagent's spawn says: whether its own level sets the model and the effort (undefined: its first request decides), and its parent loop. */
export type Spawned = { model: boolean; effort: boolean | undefined; parent: string }

// The pins of this process: 'main' and each subagent's id.
const pins = new Map<string, Pin>()
// Each loop's engine pair at its last step: a change the pin overrides is a drift, logged once.
const seen = new Map<string, Pin>()
// The loops whose model pin is paused: the engine fell back, so its model goes out.
const paused = new Map<string, true>()
// Each loop's last request: its turn, the model sent, and the one that answered (undefined: no response arrived).
const asked = new Map<string, { turnId: string; sent: string; answered?: string }>()
// The model that answered main's last request, pin On or Off.
let answered: string | undefined
// The spawns not yet at their first request, by agent id.
const spawned = new Map<string, Spawned>()
// The Agent calls under way whose effort the call or the agents tab set, by tool_use_id.
const callEffort = new Map<string, boolean>()
let pinWrite: Promise<void> = Promise.resolve()
// The session main's pin file belongs to.
let session: string | undefined
let syncing: Promise<void> = Promise.resolve()
type OwnPick = { effort?: string; model?: string }
// This session's own picks not yet in main's pin, as the command or the switch named them; never
// read from settings.json. An effort of `auto` drops the pin's level: the engine's default goes out.
let pick: OwnPick = {}
// A /model or /fast of another plugin under way: its model switch is no pick.
let otherCommand = false
// What a model switch of this session may write to `model`: the settings object before it (read under
// the lock), when it was read (ms), and the switch's requested and resolved model (null request: the key removed), or
// `own`, this session's model, for a picker pick of it, which names no request. The key goes back once, only while it holds that value; RESTORE_MS after the read the restore is off.
let restore: { before: Record<string, unknown>; at: number; model?: string | null; resolved?: string; own?: string } | undefined
const RESTORE_MS = 60_000
// ultrathink typed: 'next' until main's next turn, then that turn's id.
let ultra: string | undefined

/** Forgets every pin and pending command (a test's fresh process). */
export function resetPin(): void {
  for (const one of [pins, seen, paused, asked, spawned, callEffort]) one.clear()
  pick = {}
  otherCommand = false
  session = restore = ultra = answered = undefined
}

/** The model that answered main's last request; undefined before one. */
export function mainAnswered(): string | undefined {
  return answered
}

/** A model's family (a key of MODEL_IDS) from its alias, claude- name (claude-haiku), id, or any of them with a 1M tail; undefined for another. */
export function familyOf(model: string): string | undefined {
  const base = model.replace(/\[.*\]$/, '')
  return Object.keys(MODEL_IDS).find(name => base === name || base === `claude-${name}` || base.includes(`-${name}-`))
}

/** Whether two model names (a `[1m]` tail aside) name the same model: an alias is its table id or the one before it, by engine version; two full ids only when equal. */
export function sameModel(a: string, b: string): boolean {
  const ids = (model: string) => {
    const base = model.replace(/\[.*\]$/, '')
    const id = MODEL_IDS[base]
    return id === undefined ? [base] : withPrevious(id)
  }
  const names = ids(b)
  return ids(a).some(id => names.includes(id))
}

/** Main's start pin: deck's Model row, else the engine's model; the model's family Effort row, else the Effort row, else the engine's effort. */
export function mainStart(engine: Pin, deck: DeckLevels): Pin {
  const model = deck.model ?? engine.model
  const family = familyOf(model)
  const effort = (family === undefined ? undefined : deck.family[family]) ?? deck.effort
  return { model, effort: effort === undefined ? engine.effort : (effort as Effort) }
}

/** A subagent's start pin: a level its own source sets is the engine's (it applied it), else its parent's. */
export function subStart(engine: Pin, named: { model: boolean; effort: boolean }, parent: Pin | undefined): Pin {
  return {
    model: named.model || parent === undefined ? engine.model : parent.model,
    effort: named.effort || parent === undefined ? engine.effort : parent.effort,
  }
}

/**
 * What a spawn's own sources set, in the order the agents tab and the call reach the spawn (`decide`
 * in agents.ts: the tab's level only where the call names none, unless forced): the model when the
 * spawn names one (the tab's or the call's), the agent's file names one, or the engine resolved
 * another than the parent's (the definition's: an inherited model is the parent's); the effort when
 * the call carries one (`effortSet`, the tab's or the call's) or the file names one, else undefined.
 * A fork inherits the parent; a workflow script's agent keeps its own levels (the `<workflow>/<step>`
 * sidecar rows name no subagent type, so they are never looked up by it).
 */
export function spawnLevels(e: Pick<AgentSpawnInput, 'fork' | 'workflow' | 'model' | 'parentModel'>, resolved: string, effortSet: boolean | undefined, file: DeckAgentFile | undefined): { model: boolean; effort: boolean | undefined } {
  if (e.fork) return { model: false, effort: false }
  if (e.workflow !== undefined) return { model: true, effort: true }
  const fileModel = file?.model !== undefined && file.model !== 'inherit'
  return {
    model: e.model !== undefined || fileModel || !sameModel(resolved, e.parentModel),
    effort: effortSet === true || file?.effort !== undefined ? true : undefined,
  }
}

/** The pin keys of a settings object a switch writes: `model` alone (deck answers /effort itself). */
function pinValues(settings: Record<string, unknown>): Map<string, unknown> {
  return new Map<string, unknown>([['model', settings.model]])
}

/** The pin keys whose value differs between two settings objects, with both values. */
export function changedPins(before: Record<string, unknown>, after: Record<string, unknown>): { key: string; was: unknown; now: unknown }[] {
  const was = pinValues(before)
  const now = pinValues(after)
  return [...new Set([...was.keys(), ...now.keys()])]
    .filter(key => JSON.stringify(was.get(key)) !== JSON.stringify(now.get(key)))
    .map(key => ({ key, was: was.get(key), now: now.get(key) }))
}

/** The settings text with each changed pin key back at its old value (undefined removes it), every other key kept; undefined when it is no JSON object. */
export function restoredText(text: string, changes: readonly { key: string; was: unknown }[]): string | undefined {
  let out: string | undefined = text
  for (const change of changes) {
    if (out === undefined) return undefined
    out = mergeSetting(out, change.key, change.was)
  }
  return out
}

/** A stored effort row's level: a non-empty Effort choice, else undefined (unset, Not set). */
function levelOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' && EFFORT_CHOICES.includes(value) ? value : undefined
}

/** deck's rows as stored by deck (claude-stored.json), never settings.json: a value another session leaked there has no effect. */
async function deckLevels($: EngineInterface): Promise<DeckLevels> {
  const [held, stored, cliModel, cliEffort] = await Promise.all([readHeld($).catch(() => undefined), readStored($), $.env.get('CLAUDE_DECK_CLI_MODEL'), $.env.get('CLAUDE_DECK_CLI_EFFORT')])
  const model = cliModel === '1' ? undefined : held?.model
  return {
    model: typeof model === 'string' && model !== '' && model !== 'default' ? model : undefined,
    // Started with --effort: the engine sends that level, so no Effort row applies.
    effort: cliEffort === '1' ? undefined : levelOf(stored['claude.effort']?.value),
    family: cliEffort === '1' ? {} : Object.fromEntries(Object.keys(MODEL_IDS).map(name => [name, levelOf(stored[`claude.effort.${name}`]?.value)])),
  }
}

/** The pin folder, <cache dir>/claude-deck/pin; undefined with no cache dir. */
export async function pinDir($: EngineInterface): Promise<string | undefined> {
  const cache = await cacheHome($)
  return cache === undefined ? undefined : `${cache}/claude-deck/pin`
}

/** A pin file's text as a pin: a non-empty model and an effort level or none; else undefined. */
function parsePin(text: string | undefined): Pin | undefined {
  const raw = parseObject(text ?? '')
  if (raw === undefined || typeof raw.model !== 'string' || raw.model === '') return undefined
  const effort = typeof raw.effort === 'number' || levelOf(raw.effort) !== undefined ? (raw.effort as Effort) : undefined
  return { model: raw.model, effort }
}

/** The pick a pin file's text holds: a non-empty model, an effort level or `auto`; empty for none. */
function parsePick(text: string | undefined): OwnPick {
  const raw = parseObject(text ?? '')?.pick as Record<string, unknown> | null | undefined
  const effort = raw?.effort === AUTO ? AUTO : levelOf(raw?.effort)
  return {
    ...(typeof raw?.model === 'string' && raw.model !== '' ? { model: raw.model } : {}),
    ...(effort === undefined ? {} : { effort }),
  }
}

/** Saves main's pin (none before its first request) and the pending pick for this session (temp file and rename); detached, so no request waits on the disk. */
function savePin($: EngineInterface, pin: Pin | undefined): void {
  const id = session
  if (id === undefined) return
  const text = `${JSON.stringify({ ...pin, ...(pick.model === undefined && pick.effort === undefined ? {} : { pick }) })}\n`
  pinWrite = pinWrite.then(async () => {
    const dir = await pinDir($)
    if (dir === undefined) return
    await ensureDir($, dir)
    await writeWhole($, `${dir}/${fileId(id)}.json`, text)
  }).catch((err: unknown) => logError($, `deck: the pin file: ${err}`))
}

/** Saves a new pick before the command returns: a plugin reload before the next request would drop it. */
async function savePick($: EngineInterface): Promise<void> {
  await syncSession($).catch((err: unknown) => logError($, `deck: the pin file: ${err}`))
  savePin($, pins.get('main'))
  await pinWrite
}

/** Ends main's pause: a pick of the user's, or another session. */
function unpauseMain(): void {
  paused.delete('main')
  asked.delete('main')
}

/** Pauses a loop's model pin at the engine's fallback to `model`: one toast for main, one log row for a subagent. */
function pause($: EngineInterface, key: string, model: string): void {
  if (paused.has(key)) return
  setAgent(paused, key, true)
  if (key === 'main') $.ui.toast(`Model pin paused: Claude Code fell back to ${model}. Pick a model to pin again.`)
  else void logAction($, { agent: key, feature: 'pinModelEffort', tool: 'fallback', before_chars: 0, after_chars: 0 })
}

/**
 * Whether the engine moved this loop to a fallback model since its last request: the model that
 * answered in place of the one sent (a refusal), or another one in the same turn after a request with
 * no response (an API error). A settings.json write from another session looks like neither.
 */
function fallbackStep(key: string, e: TurnStepInput, last: Pin | undefined): boolean {
  const request = asked.get(key)
  if (last === undefined || request === undefined || sameModel(last.model, e.model)) return false
  if (request.answered === undefined) return request.turnId === e.turnId
  return !sameModel(request.answered, request.sent) && sameModel(request.answered, e.model)
}

function setMain($: EngineInterface, pin: Pin): Pin {
  pins.set('main', pin)
  savePin($, pin)
  return pin
}

/**
 * A new session id (a start, a resume, a /clear): its saved pin is main's (saved again, so the temp
 * sweep counts its age from this use), else main's pin so far is saved under it. A saved pick is
 * pending again, under any pick made since. One at a time: a step waits for a command's read.
 */
function syncSession($: EngineInterface): Promise<void> {
  syncing = syncing.catch(() => undefined).then(() => syncNow($))
  return syncing
}

async function syncNow($: EngineInterface): Promise<void> {
  const id = await $.session.id()
  if (id === session) return
  session = id
  unpauseMain()
  const dir = await pinDir($)
  const path = dir === undefined ? undefined : `${dir}/${fileId(id)}.json`
  // A failed read (the file swept since the check, a permission error) leaves the session unsynced: the next step reads again.
  const text = path !== undefined && (await $.fs.exists(path))
    ? await $.fs.read(path).catch((err: unknown) => {
        session = undefined
        logError($, `deck: the pin file: ${err}`)
        return undefined
      })
    : undefined
  // The read failed, or a resume ended this session during it.
  if (session !== id) return
  pick = { ...parsePick(text), ...pick }
  const main = parsePin(text) ?? pins.get('main')
  if (main !== undefined) pins.set('main', main)
  if (main !== undefined || pick.model !== undefined || pick.effort !== undefined) savePin($, main)
}

/** Notes a typed prompt: `ultrathink` in it leaves main's next turn its engine effort. */
export function promptTyped(text: string): void {
  if (/\bultrathink\b/i.test(text)) ultra = 'next'
}

/** A /effort argument: one of the Effort choices, or `auto` (the model's default); anything else (none, a typo) is undefined. */
export function effortArg(args: string): string | undefined {
  const typed = args.trim().toLowerCase()
  return typed === AUTO ? AUTO : levelOf(typed)
}

const AUTO = 'auto'
/** The chip of deck's effort question; the keepalive's dialog cancel leaves a dialog with it alone. */
export const EFFORT_HEADER = 'Effort'
// The question's four options (the dialog's cap); max, and auto, are typed under Other.
// shortcut: one list for every model, Claude Code names no model's levels; narrow it when it does.
const EFFORT_OPTIONS: readonly string[] = ['low', 'medium', 'high', 'xhigh']

/** settings.json as it is now, read under its lock, as the before of a model switch; armed now. */
async function armRestore($: EngineInterface): Promise<void> {
  const before = await inFileLock($, async () => parseObject((await readSettings($)).text))
  restore = before === undefined ? undefined : { before, at: await $.clock.now() }
}

/** Whether a command's origin may move the pin (rule II): the user's own Enter, or deck's own `$.command.run`. */
function ownOrigin(origin: PromptOrigin): boolean {
  return origin.kind === 'composer' || (origin.kind === 'plugin' && origin.name === 'deck')
}

/** Before a /model or /fast runs: the restore's before; another plugin's run makes its switch no pick. */
export async function commandStart($: EngineInterface, e: { origin: PromptOrigin }): Promise<void> {
  otherCommand = !ownOrigin(e.origin)
  await armRestore($)
}

/** Before every model switch (PreModelSwitch): the restore's before, read now under the lock, never an older arm's. */
export async function switchStart($: EngineInterface): Promise<void> {
  await armRestore($)
}

/**
 * A model switch of this session (PostModelSwitch): the user's (command, picker) is the pick, unless
 * another plugin's command runs; a switch that may write the file (command, picker, sdk) gives the
 * restore its requested model, an engine one (auto, resume) none.
 */
export function modelSwitched(e: { source: string; requested_model: string | null; to_model: string }): boolean {
  if (restore !== undefined && (e.source === 'command' || e.source === 'picker' || e.source === 'sdk')) restore = { ...restore, model: e.requested_model, resolved: e.to_model }
  if ((e.source !== 'command' && e.source !== 'picker') || otherCommand) return false
  pick = { ...pick, model: e.requested_model ?? e.to_model }
  unpauseMain()
  return true
}

/** An engine switch of main (PostModelSwitch, source auto) to another model than the pin's is a fallback: the pin pauses, and the status line names no pinned model. */
export async function autoSwitched($: EngineInterface, toModel: string): Promise<void> {
  const pinned = pick.model ?? pins.get('main')?.model
  if (pinned === undefined || sameModel(pinned, toModel)) return
  pause($, 'main', toModel)
  await setFacts($, { pinModel: '' })
}

/** After this session's own switch: the status facts name the new model and its level at once, not at the next request; the hint is redrawn. */
export async function switchFacts($: EngineInterface, toModel: string): Promise<void> {
  const pair = await currentPair($, toModel)
  await setFacts($, { pinModel: toModel, pinEffort: pair.effort ?? '' })
  $.ui.invalidate('ui.render')
}

/**
 * Puts `model` in settings.json back to its value before the switch, once, while it holds the
 * requested value (another value is another session's or a deck row's and stays), in the locked queue
 * as a read-merge-write of that key alone. The restore is off once it put the key back, once the key
 * holds a third value, and RESTORE_MS after it was armed.
 */
export async function restoreCheck($: EngineInterface): Promise<void> {
  const want = restore
  if (want === undefined) return
  if ((await $.clock.now()) - want.at > RESTORE_MS) {
    restore = undefined
    return
  }
  if (want.model === undefined) return
  const requested = want.model === null ? undefined : want.model
  await inFileLock($, async mine => {
    const { path, text } = await readSettings($)
    const now = text === undefined ? undefined : parseObject(text)
    if (now === undefined || text === undefined) return
    const change = changedPins(want.before, now).find(one => one.key === 'model')
    if (change === undefined) return
    if (restore !== want) return
    restore = undefined
    // Only a bare known alias can be written in either engine spelling for this switch.
    const aliasWrite = requested !== undefined && Object.hasOwn(MODEL_IDS, requested)
      && (change.now === `claude-${requested}[1m]` || change.now === want.resolved)
    const ownWrite = want.own !== undefined && typeof change.now === 'string' && sameModel(change.now, want.own)
    if (want.own === undefined ? change.now !== requested && !aliasWrite : !ownWrite) return
    const merged = restoredText(text, [change])
    if (merged !== undefined) await writeWhole($, path, merged, mine)
  })
}

/**
 * When a /model or /fast returns: its write goes back (restoreCheck). A /model that names the model in
 * use raises no switch, yet the engine has written it by now: `args` (the picker: this session's own
 * model) says what to put back. Any other run without a switch (a dismissed picker) disarms the restore.
 */
export async function commandDone($: EngineInterface, e: { command: string; args: string }): Promise<void> {
  otherCommand = false
  const armed = restore
  if (armed === undefined || armed.model !== undefined) return restoreCheck($)
  if (e.command === 'model') {
    const asked = e.args.trim()
    // shortcut: the picker's Default row picked again stays removed from the file; put it back when the engine names the picker's pick.
    const own = pick.model ?? pins.get('main')?.model ?? answered
    const at = await $.clock.now()
    if (asked !== '') restore = { ...armed, at, model: asked === 'default' ? null : asked }
    else if (own !== undefined) restore = { ...armed, at, model: own, own }
    await restoreCheck($)
  }
  restore = undefined
}

/** Main's pin after this session's own picks: the switched model (a new one takes its family's row), then the named level (`auto`: none). */
async function adopted($: EngineInterface, e: Pin, pin: Pin): Promise<Pin> {
  let { model, effort } = pin
  if (pick.model !== undefined) {
    if (!sameModel(pick.model, model)) effort = mainStart(e, { ...(await deckLevels($)), model: pick.model }).effort
    // Taken also when it is the same: an alias picked over the previous id moves to the id the engine resolves.
    model = pick.model
  }
  if (pick.effort !== undefined) effort = pick.effort === AUTO ? undefined : (pick.effort as Effort)
  return { model, effort }
}

/** A level as the effort line names it. */
const effortName = (effort: Effort | undefined): string => (effort === undefined ? 'auto (the model default)' : String(effort))

/** Main's effort level as the hint and the status line name it: the pin's, or this session's own pick before its first request; `auto` is none. */
function mainLevel(): string | undefined {
  const effort = pins.get('main')?.effort
  if (effort !== undefined) return typeof effort === 'string' ? effort : undefined
  return pick.effort === AUTO ? undefined : pick.effort
}

/** The hint line with `level` where the engine's effort pill sits; a line without the pill, or no level, goes back as it came. */
export function pinHint(hint: string, level: string | undefined): string {
  return level === undefined ? hint : hint.replace(/(● )(\S+)( · \/effort)/, `$1${level}$3`)
}

/**
 * A /model or /effort row's text with the save claims out: the pin puts each save back, so the row
 * must not say it reached new sessions. Other text goes back as it came (nothing matches there).
 */
export function pinOutputText(text: string): string {
  return text
    .replaceAll(' and saved as your default for new sessions', ' for this session only')
    .replaceAll(' (saved as your default for new sessions)', ' (this session only)')
}

/**
 * Sets main's effort now (`auto`: the pin's level dropped), or at main's first request when it has no
 * pin yet; the status facts are on disk before this returns, so the status line rerun after the
 * command's row reads them, and the hint is redrawn.
 */
async function setEffort($: EngineInterface, level: string): Promise<void> {
  // After a plugin reload main's pin is only in its file until this read.
  await syncSession($).catch((err: unknown) => logError($, `deck: the pin file: ${err}`))
  const main = pins.get('main')
  // A pick too until main's next request: a /model beside it would give the level of the new model's row.
  pick = { ...pick, effort: level }
  if (main === undefined) await savePick($)
  else setMain($, { ...main, effort: level === AUTO ? undefined : (level as Effort) })
  await setFacts($, { pinEffort: level === AUTO ? '' : level }).catch((err: unknown) => logError($, `deck: the pin's status facts: ${err}`))
  $.ui.invalidate('ui.render')
}

/**
 * The /effort command, answered in place (the engine's runs not, so nothing is written to
 * settings.json): `/effort <level>` or `auto` sets this session's level, from the user's own command
 * or deck's own `$.command.run` only (rule II); with no level, deck's question (header Effort: four
 * levels, max or auto under Other) asks the person, from any origin (a key's command may come
 * unclassified). Another origin with a level, a dismissal, `-p` (no one to ask) or a text that is no
 * level changes nothing; each case answers one line.
 */
export async function answerEffort($: EngineInterface, e: { args: string; origin: PromptOrigin }): Promise<{ text: string }> {
  const now = () => effortName(pins.has('main') ? pins.get('main')!.effort : pick.effort === AUTO ? undefined : (pick.effort as Effort | undefined))
  let typed = e.args.trim()
  // A level in the command needs the user's or deck's origin; the question's answer is the person's own, from any origin (a key).
  if (typed !== '' && !ownOrigin(e.origin)) return { text: `Effort ${now()} for this session: only you or deck change it.` }
  if (typed === '') {
    const answer = await $.ui.ask(`Effort for this session (now ${now()})? max or auto under Other.`, { header: EFFORT_HEADER, options: EFFORT_OPTIONS }).catch(() => undefined)
    if (answer === undefined) return { text: `Effort ${now()} for this session, unchanged.` }
    typed = answer
  }
  const level = effortArg(typed)
  if (level === undefined) return { text: `Effort unchanged: "${typed}" is no effort level.` }
  await setEffort($, level)
  return { text: `Effort ${effortName(level === AUTO ? undefined : (level as Effort))} for this session` }
}

/**
 * The prompt advisor's Switch: this session's pick, as the user's own /model and /effort would make
 * it, so main's next request (turn.step) sends the pair; the status line shows it at once.
 */
export async function adviseSwitch($: EngineInterface, pair: { model: string; effort: string }): Promise<void> {
  pick = { model: pair.model, effort: pair.effort }
  unpauseMain()
  await savePick($)
  await setFacts($, { pinModel: pair.model, pinEffort: pair.effort }).catch((err: unknown) => logError($, `deck: the pin's status facts: ${err}`))
  $.ui.invalidate('ui.render')
}

/**
 * The pair main's next request carries, as far as deck can tell before it: main's pin; else the
 * pin's start on `engineModel` (deck's rows); either moved by this session's own picks since
 * (adopted); else the model's level in settings.json. An effort none of them names is absent.
 */
export async function currentPair($: EngineInterface, engineModel: string): Promise<{ model: string; effort?: string }> {
  const engine = { model: engineModel, effort: undefined }
  const start = pins.get('main') ?? mainStart(engine, await deckLevels($))
  const pinned = pick.model !== undefined || pick.effort !== undefined ? await adopted($, engine, start) : start
  if (typeof pinned.effort === 'string') return { model: pinned.model, effort: pinned.effort }
  const settings = parseObject((await readSettings($)).text ?? '')
  const family = familyOf(pinned.model)
  // A full id's own level first, then its family's.
  const level = levelOf(modelEffortOf(settings, pinned.model.replace(/\[.*\]$/, '')) ?? (family === undefined ? undefined : modelEffortOf(settings, MODEL_IDS[family] ?? '')))
  return level === undefined ? { model: pinned.model } : { model: pinned.model, effort: level }
}

/** Notes an Agent call's effort as the agents tab left it (agents.ts runs first), for its spawn. */
export function agentCall(id: string, effort: unknown): void {
  callEffort.set(id, effort !== undefined)
}

export function agentCallDone(id: string): void {
  callEffort.delete(id)
}

/**
 * Notes a started subagent's own levels (spawnLevels) and its parent loop, for its first request;
 * agents.ts's spawn hook calls it with the spawn as the agents tab left it and the type's file.
 */
export function agentSpawned(e: Pick<AgentSpawnInput, 'fork' | 'workflow' | 'model' | 'parentModel' | 'tool_use_id' | 'parentAgentId'>, agentId: string, resolved: string, file: DeckAgentFile | undefined): void {
  setAgent(spawned, agentId, { ...spawnLevels(e, resolved, callEffort.get(e.tool_use_id), e.workflow === undefined ? file : undefined), parent: e.parentAgentId ?? 'main' })
}

/**
 * One model request's pair, at once: the loop's pin, set at its first request (mainStart; subStart
 * from its spawn, an effort no source named kept only when it differs from the parent's engine
 * effort now, as a definition's does), main's moved by this session's own command since its last
 * step; an ultrathink turn keeps the engine's effort; a paused model pin (pause) keeps the engine's
 * model until it is the pinned one again. The settings restore runs detached.
 */
export async function stepPin($: EngineInterface, e: TurnStepInput): Promise<Pin> {
  const key = e.agentId ?? 'main'
  const engine = { model: e.model, effort: e.effort }
  const last = seen.get(key)
  let pin = pins.get(key)
  if (key === 'main') {
    await syncSession($)
    pin = pins.get('main') ?? setMain($, mainStart(engine, await deckLevels($)))
    // A late write of a model switch goes back, off the request path.
    if (restore !== undefined) void restoreCheck($).catch((err: unknown) => logError($, `deck: the pin's settings restore: ${err}`))
    if (pick.effort !== undefined || pick.model !== undefined) {
      const taken = await adopted($, engine, pin)
      // Emptied first: setMain saves the pick still pending.
      pick = {}
      pin = setMain($, taken)
    }
    if (ultra === 'next') ultra = e.turnId
  } else if (pin === undefined) {
    // No spawn seen (a forked skill): the parent's pin, as rule V wants for a skill's own levels.
    const spawn = spawned.get(key) ?? { model: false, effort: false, parent: 'main' }
    spawned.delete(key)
    const effort = spawn.effort ?? e.effort !== seen.get(spawn.parent)?.effort
    setAgent(pins, key, (pin = subStart(engine, { model: spawn.model, effort }, pins.get(spawn.parent))))
  }
  if (sameModel(pin.model, e.model)) paused.delete(key)
  else if (fallbackStep(key, e, last)) pause($, key, e.model)
  const free = paused.has(key)
  const out = { model: free || sameModel(pin.model, e.model) ? e.model : pin.model, effort: key === 'main' && ultra === e.turnId ? e.effort : (pin.effort ?? e.effort) }
  setAgent(seen, key, engine)
  const moved = last !== undefined && ((!free && last.model !== e.model) || last.effort !== e.effort)
  if (moved && (out.model !== e.model || out.effort !== e.effort)) void logAction($, { agent: key, feature: 'pinModelEffort', tool: 'turn.step', before_chars: 0, after_chars: 0 })
  if (key === 'main') {
    const facts = { pinModel: out.model === e.model ? '' : out.model, pinEffort: typeof pin.effort === 'string' ? pin.effort : '' }
    void setFacts($, facts).catch((err: unknown) => logError($, `deck: the pin's status facts: ${err}`))
  }
  return out
}

const pinOn = ($: EngineInterface): Promise<boolean> =>
  read($, CONFIG).then(
    ({ values }) => values[PIN_ROW] === true,
    () => false,
  )

/**
 * The pin's hooks, registered after registerAgents so its Agent hook sees the agents tab's effort (the
 * spawn is noted from agents.ts's own spawn hook: one unmatched hook per event); each fails open: a throw in deck's own steps is logged and the request or command goes on as it came.
 */
export function registerPin(on: On): void {
  on('turn.step', async function* ($, step, next) {
    // The spend guard times its question from each agent's last request (one unmatched turn.step per plugin).
    noteStep($, step.agentId)
    // Block opusplan first: the pin then starts on, or overrides, the model it sends.
    const e = await blockStep($, step)
    const out = await (async () => {
      if (await pinOn($)) return stepPin($, e)
      if (e.agentId === undefined) void setFacts($, { pinModel: '', pinEffort: '' }).catch((err: unknown) => logError($, `deck: the pin's status facts: ${err}`))
      return undefined
    })().catch((err: unknown) => {
      logError($, `deck: the model and effort pin: ${err}`)
      return undefined
    })
    const key = e.agentId ?? 'main'
    // Noted before it is sent: a request that throws had no response.
    if (out !== undefined) setAgent(asked, key, { turnId: e.turnId, sent: out.model })
    const response = yield* next(out === undefined ? e : { ...e, ...out })
    if (response.stopReason !== null) {
      const model = response.usage?.model ?? (out ?? e).model
      if (key === 'main') answered = model
      if (out !== undefined) setAgent(asked, key, { turnId: e.turnId, sent: out.model, answered: model })
    }
    return response
  })
  // A resume goes on in another conversation: this one's pin and pending pick are not its own (a /clear carries both).
  on('session.end', { reason: 'resume' }, async (_$, e, next) => {
    for (const one of [pins, seen, paused, asked]) one.delete('main')
    pick = {}
    session = undefined
    return next(e)
  })
  // /effort is answered here, never by the engine: no settings.json write, so nothing to put back.
  on('command.run', { command: 'effort' }, async ($, e, next) => {
    if (!(await pinOn($))) return next(e)
    return answerEffort($, e)
  }).catch(($, e, next) => {
    logError($, `deck: the pin's /effort: ${next.error.kind} ${next.error.message ?? ''}`)
    return next.called ? next(e) : { text: 'Effort unchanged: deck could not set it.' }
  })
  // The engine's hint names its own effort; the pin's level is what the next request sends.
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    if (!(await pinOn($))) return next(e)
    const hint = pinHint(e.props.hint, mainLevel())
    return hint === e.props.hint ? next(e) : next({ ...e, props: { ...e.props, hint } })
  })
  // The engine's /model and /effort rows say they saved for new sessions; the pin puts the saves back, so the rows say this session only.
  on('ui.render', { component: 'CommandOutput' }, async ($, e, next) => {
    if (!(await pinOn($))) return next(e)
    const text = pinOutputText(e.props.text)
    return text === e.props.text ? next(e) : next({ ...e, props: { ...e.props, text } })
  })
  for (const command of ['model', 'fast']) {
    on('command.run', { command }, async ($, e, next) => {
      const pinned = await pinOn($)
      if (pinned) await commandStart($, e).catch((err: unknown) => logError($, `deck: the pin before /${command}: ${err}`))
      try {
        return await next(e)
      } finally {
        if (pinned) await commandDone($, e).catch((err: unknown) => logError($, `deck: the pin after /${command}: ${err}`))
      }
    })
  }
  // Only a trigger: the restore puts back nothing but the model this session's switch wrote.
  on('classic.ConfigChange', async ($, e, next) => {
    if (e.source === 'user_settings') await restoreCheck($).catch((err: unknown) => logError($, `deck: the pin at a settings change: ${err}`))
    return next(e)
  })
  on('classic.PreModelSwitch', async ($, e, next) => {
    const deny = await blockSwitch($, e.requested_model)
    if (deny !== undefined) return deny
    if (await pinOn($)) await switchStart($).catch((err: unknown) => logError($, `deck: the pin before a model switch: ${err}`))
    const out = await next(e)
    if (out?.permissionDecision !== undefined) return out
    return (await confirmSwitch($, e)) ?? out
  })
  on('classic.PostModelSwitch', async ($, e, next) => {
    if (await pinOn($)) {
      if (modelSwitched(e)) {
        await savePick($)
        await switchFacts($, e.to_model).catch((err: unknown) => logError($, `deck: the pin's status facts: ${err}`))
      }
      if (e.source === 'auto') await autoSwitched($, e.to_model).catch((err: unknown) => logError($, `deck: the pin's status facts: ${err}`))
      await restoreCheck($).catch((err: unknown) => logError($, `deck: the pin after a model switch: ${err}`))
    }
    return next(e)
  })
  on('prompt.submit', { origin: { kind: 'composer' } }, async (_$, e, next) => {
    promptTyped(e.text)
    return next(e)
  })
  on('tool.call', { tool: 'Agent' }, async (_$, e, next) => {
    agentCall(e.tool_use_id, e.effort)
    try {
      return await next(e)
    } finally {
      agentCallDone(e.tool_use_id)
    }
  })
}
