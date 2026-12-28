// deck's files for the status line, which the statusbar plugin draws: the per-session facts
// (~/.cache/claude-deck/status/<session>.env) and the hints (<claude dir>/claude-deck/statusline.env,
// from deck's settings and the leader keys). The plugin reads both; no code here calls it.
import { atom, read } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { DeckConfigValues, DeckStatusFacts } from '../types'
import { claudeDir, DEFAULT_CONFIG } from './config'
import { fileId } from './economy'
import { KEY_SETS, keysOn } from './keybindings'
import { LEADER_KEYS } from './leader'
import { readOrNone, runAtRoot, writeWhole } from './run'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

const NO_FACTS: DeckStatusFacts = { mode: '', ultracode: false, name: '', keepalive: 0 }

// This session's facts as last written; the facts file's writes and removals, one after another.
let facts: { id: string; values: DeckStatusFacts } | undefined
let factsQueue: Promise<unknown> = Promise.resolve()

/** The hints file's text: each keepalive row's `mid` when its switch is On, else 0, then the leader keys while they are set. */
export function hintsText(values: DeckConfigValues, leader = false): string {
  const keepMid = (key: string) => {
    const row = values[key] as { on?: unknown; mid?: unknown } | undefined
    return row?.on === true && typeof row.mid === 'number' && Number.isInteger(row.mid) && row.mid > 0 ? row.mid : 0
  }
  // The plugin's script reads the model, mode and effort keys in this order and has no letters of its own.
  const keys = (['model', 'mode', 'effort'] as const).map(hint => LEADER_KEYS.find(row => row.hint === hint)!.key).join(',')
  return `keepMid5m=${keepMid('economy.keepaliveFiveMin')}\nkeepMid1h=${keepMid('economy.keepaliveOneHour')}\n${leader ? `leader=${keys}\n` : ''}`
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

async function homeDir($: EngineInterface): Promise<string> {
  const home = await $.env.get('HOME')
  if (!home) throw new Error('HOME is not set')
  return home
}

/** Writes the hints file from the config atom (shared by every session on the claude dir). */
export async function writeHints($: EngineInterface): Promise<void> {
  const values = (await read($, CONFIG)).values
  const dir = await claudeDir($)
  const { keys, context } = KEY_SETS.leader!
  const leader = keysOn(await readOrNone($, `${dir}/keybindings.json`), keys, context)
  await writeWhole($, `${dir}/claude-deck/statusline.env`, hintsText(values, leader))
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
