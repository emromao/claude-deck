// The mod's side of the status line under the prompt (statusline/statusline.sh draws it): pure
// functions for the layout file (from the settings), the per-session facts file and the statusLine
// key of ~/.claude/settings.json, and the $ functions that write them.
import { atom, read } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { DeckConfigValues, DeckItem, DeckStatusFacts } from '../types'
import { claudeDir, DEFAULT_CONFIG, isObject } from './config'
import { fileId } from './economy'
import { logError } from './health-log'
import { KEY_SETS, keysOn } from './keybindings'
import { LEADER_KEYS } from './leader'
import { inFileLock, mergeSetting, parseObject, readSettings } from './settings-file'
import { runAtRoot, writeWhole } from './run'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

const SCRIPT = '/statusline/statusline.sh'
const NO_FACTS: DeckStatusFacts = { mode: '', ultracode: false, name: '', keepalive: 0 }

// This session's facts as last written; the facts file's writes and removals, one after another.
let facts: { id: string; values: DeckStatusFacts } | undefined
let factsQueue: Promise<unknown> = Promise.resolve()


/** The layout file's text: each side's shown items in list order, the divider, the limits, the cacheTtl item's keepalive mids, the drop order. */
export function layoutText(values: DeckConfigValues, leader = false): string {
  const items = (values['status.items'] ?? []) as DeckItem[]
  const side = (name: DeckItem['side']) => items.filter(item => item.shown && item.side === name).map(item => item.key).join(' ')
  const drop = String(values['status.drop'] ?? '').split(/\s+/).filter(word => items.some(item => item.key === word))
  // A keepalive row's `mid` when its switch is On, else 0 (the script reads no keepalive for that TTL).
  const keepMid = (key: string) => {
    const row = values[key] as { on?: unknown; mid?: unknown } | undefined
    return row?.on === true && typeof row.mid === 'number' && Number.isInteger(row.mid) && row.mid > 0 ? row.mid : 0
  }
  const lines: [string, unknown][] = [
    ['left', side('left')],
    ['right', side('right')],
    ['divider', values['status.divider']],
    ['warnPct', values['status.warnPct']],
    ['alertPct', values['status.alertPct']],
    ['cacheWarnMin', values['status.cacheWarnMin']],
    ['keepMid5m', keepMid('economy.keepaliveFiveMin')],
    ['keepMid1h', keepMid('economy.keepaliveOneHour')],
    ['drop', drop.join(' ')],
  ]
  // statusline.sh reads the model, mode and effort keys in this order and has no letters of its own.
  if (leader) lines.push(['leader', (['model', 'mode', 'effort'] as const).map(hint => LEADER_KEYS.find(row => row.hint === hint)!.key).join(',')])
  return lines.map(([key, value]) => `${key}=${value}\n`).join('')
}

/** The facts file's text, one `key=value` per line, a pin line only when set; a line break in a value is taken out. */
export function factsText(f: DeckStatusFacts): string {
  const oneLine = (text: string) => text.replace(/[\r\n]/g, '')
  const pin = (key: string, value: string | undefined) => (value ? `${key}=${oneLine(value)}\n` : '')
  return `mode=${oneLine(f.mode)}\nultracode=${f.ultracode ? 1 : 0}\nname=${oneLine(f.name)}\nkeepalive=${f.keepalive}\n${pin('pin_model', f.pinModel)}${pin('pin_effort', f.pinEffort)}`
}

/** A session's facts file: every character of its id outside [A-Za-z0-9_-] made `_`. */
export function factsPath(home: string, sessionId: string): string {
  return `${home}/.cache/claude-deck/status/${fileId(sessionId)}.env`
}

/** The status grep, from the transcript with line numbers (`grep -n -o`): every
 * permission mode (prompt entries and Claude Code's own `permission-mode`
 * entries), each human prompt's `promptSource` marker, and the workflow keyword
 * request (absent after alt+w). */
export const STATUS_GREP: readonly string[] = ["-n", "-o", "-a", "-E", "-e", "\"permissionMode\":\"[A-Za-z]+\"|\"promptSource\":\"[a-z_]+\"|\"type\":\"workflow_keyword_request\""]

/**
 * The status facts in STATUS_GREP's output: the mode is the last `permissionMode`
 * match's value; `ultracode` when a keyword request stands after the last
 * prompt marker (it is written right after the prompt it applies to, and Claude
 * Code may write a `permission-mode` entry after it). Lines of no known form are
 * ignored; no prompt marker gives no ultracode.
 */
export function statusFromGrep(out: string): { mode?: string; ultracode: boolean } {
  let mode: string | undefined
  let promptLine = 0
  let keywordLine = 0
  for (const line of out.split('\n')) {
    const colon = line.indexOf(':')
    if (colon < 1) continue
    const n = Number(line.slice(0, colon))
    if (!Number.isInteger(n)) continue
    const piece = line.slice(colon + 1)
    const m = /^"permissionMode":"([A-Za-z]+)"$/.exec(piece)
    if (m) mode = m[1]
    else if (/^"promptSource":"[a-z_]+"$/.test(piece)) promptLine = n
    else if (piece === '"type":"workflow_keyword_request"') keywordLine = n
  }
  return { ...(mode === undefined ? {} : { mode }), ultracode: promptLine > 0 && keywordLine > promptLine }
}

/** The statusLine command that runs this release's script; a `'` in the root is written `'\''`. */
export function statusCommand(root: string): string {
  return `bash '${root.replace(/'/g, `'\\''`)}${SCRIPT}'`
}

/** Whether a command runs a deck release's script, this one's or an earlier one's (each has its own root). */
export function isDeckCommand(command: unknown): boolean {
  return typeof command === 'string' && command.startsWith("bash '") && command.endsWith(`${SCRIPT}'`)
}

/**
 * What the switch does to the settings' statusLine `current`: On sets `ours` and saves the earlier
 * value (`{}` when there was none), never a deck command; Off over a deck command puts the saved
 * value back (`value: undefined` removes the key) and forgets it. Anything else changes nothing.
 */
export function decideStatusLine(
  enabled: boolean,
  current: unknown,
  ours: object,
  saved: { statusLine?: unknown } | undefined,
): { set?: { value: unknown }; save?: { statusLine?: unknown }; forget?: true } {
  const deck = isObject(current) && isDeckCommand(current.command)
  if (!enabled) return deck ? { set: { value: saved?.statusLine }, forget: true } : {}
  if (JSON.stringify(current) === JSON.stringify(ours)) return {}
  // An earlier release's line: what it saved stays the earlier value.
  if (deck) return saved === undefined ? { set: { value: ours }, save: {} } : { set: { value: ours } }
  return { set: { value: ours }, save: current === undefined ? {} : { statusLine: current } }
}

/** Whether a managed settings object sets a statusLine of its own (it outranks the user file's). */
export function managedStatusLine(settings: Record<string, unknown> | undefined): boolean {
  return settings !== undefined && 'statusLine' in settings
}

/** `text` without the status line's ANSI color codes. */
export function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, '')
}

/**
 * One status line JSON line for the panel's preview: this moment's facts in the script's paths, the
 * cache warm for the next 50 minutes (an hour's ttl), effort xhigh, thinking on, both rate limits empty.
 */
export function previewInput(facts: { sessionId: string; cwd: string; model: string; version: string; usedTokens: number; outputTokens: number; window: number; cost: number }): string {
  return JSON.stringify({
    session_id: facts.sessionId,
    cwd: facts.cwd,
    model: { display_name: facts.model.replaceAll('claude-', '') },
    version: facts.version,
    cost: { total_cost_usd: facts.cost },
    context_window: {
      total_input_tokens: facts.usedTokens,
      total_output_tokens: facts.outputTokens,
      used_percentage: (facts.usedTokens / facts.window) * 100,
    },
    prompt_cache: { warm: true, ttl: '1h', expires_at: Math.ceil(Date.now() / 1000) + 3000 },
    effort: { level: 'xhigh' },
    thinking: { enabled: true },
    rate_limits: { five_hour: { used_percentage: 0 }, seven_day: { used_percentage: 0 } },
  })
}

async function homeDir($: EngineInterface): Promise<string> {
  const home = await $.env.get('HOME')
  if (!home) throw new Error('HOME is not set')
  return home
}

async function readIfThere($: EngineInterface, path: string): Promise<string | undefined> {
  return (await $.fs.exists(path)) ? $.fs.read(path) : undefined
}

/** Writes the layout file statusline.sh reads from the config atom (shared by every session on the claude dir). */
export async function writeLayout($: EngineInterface): Promise<DeckConfigValues> {
  const values = (await read($, CONFIG)).values
  const dir = await claudeDir($)
  const { keys, context } = KEY_SETS.leader!
  const leader = keysOn(await readIfThere($, `${dir}/keybindings.json`), keys, context)
  await writeWhole($, `${dir}/claude-deck/statusline.env`, layoutText(values, leader))
  return values
}

/**
 * Writes the layout file from the config atom, then sets or restores statusLine in
 * the settings file readSettings names (CLAUDE_CONFIG_DIR's when set) as decideStatusLine says, keeping the earlier value in
 * ~/.claude/claude-deck/statusline-previous.json. A settings file that is no JSON object is left as it is.
 * The settings file's read-decide-write runs in the locked settings queue (inFileLock); a start that
 * finds the line as it should be (nearly every start) takes no lock.
 */
export async function applyStatus($: EngineInterface): Promise<void> {
  const values = await writeLayout($)
  const savedPath = `${await claudeDir($)}/claude-deck/statusline-previous.json`
  // Reads and decides; true when the decision changes the settings file (decideStatusLine sets `set`
  // with every change), written only with `write`.
  const step = async (write: boolean): Promise<boolean> => {
    const { path: settingsPath, text } = await readSettings($)
    const settings = parseObject(text)
    if (settings === undefined) {
      logError($, `deck: the status line: ${settingsPath} is not a JSON object, left as it is`)
      return false
    }
    const savedText = await readIfThere($, savedPath)
    const saved = savedText === undefined ? undefined : parseObject(savedText)
    // Writing over it would lose the operator's earlier line.
    if (saved === undefined && savedText !== undefined) throw new Error(`${savedPath} is not a JSON object; nothing changed`)
    const ours = { type: 'command', command: statusCommand($.plugin.root), padding: 0, refreshInterval: 30 }
    const decision = decideStatusLine(values['status.enabled'] === true, settings.statusLine, ours, saved)
    if (decision.set === undefined || !write) return decision.set !== undefined
    if (decision.save) await writeWhole($, savedPath, `${JSON.stringify(decision.save)}\n`)
    await writeWhole($, settingsPath, mergeSetting(text, 'statusLine', decision.set.value)!)
    if (decision.forget) await runAtRoot($, ['rm', '-f', '--', savedPath])
    return true
  }
  // Read again under the lock: another session may have changed the file since the first read.
  if (await step(false)) await inFileLock($, () => step(true))
}

/** Runs one facts-file step after the ones before it, so the last write or removal lands last. */
function queued(step: () => Promise<unknown>): Promise<unknown> {
  const run = factsQueue.then(step)
  factsQueue = run.catch(() => undefined)
  return run
}

/** Merges `patch` into this session's facts; writes the facts file only when a value changed. */
export async function setFacts($: EngineInterface, patch: Partial<DeckStatusFacts>): Promise<void> {
  const [id, home] = await Promise.all([$.session.id(), homeDir($)])
  // Merged in the queue, on the facts the update before left; cached only once written, so a failed write leaves the next identical update to write again.
  await queued(async () => {
    const old = facts?.id === id ? facts.values : undefined
    const values = { ...(old ?? NO_FACTS), ...patch }
    if (old !== undefined && factsText(values) === factsText(old)) return
    await writeWhole($, factsPath(home, id), factsText(values))
    facts = { id, values }
  })
}

/** Removes an ending session's facts file and forgets its facts. */
export async function dropFacts($: EngineInterface, sessionId: string): Promise<void> {
  const path = factsPath(await homeDir($), sessionId)
  // Forgotten in the queue: a setFacts queued before would otherwise cache this session's facts again after the clear.
  await queued(() => {
    if (facts?.id === sessionId) facts = undefined
    return runAtRoot($, ['rm', '-f', '--', path])
  })
}
