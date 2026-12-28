// The cold peer blocks: a peer message to an idle session whose prompt cache expired makes it
// re-cache its whole context. The out block refuses the model's SendMessage to such a peer; the in
// block holds a peer message for this cold session in an inbox file, and the session's next prompt
// carries it. The cache state is the status line's, as the cache guard reads it.
import type { EngineInterface, PromptSubmitInput, PromptSubmitResult, SessionReceiveInput, SessionReceiveResult, SessionSendInput, SessionSendResult } from 'claude-code'

import type { DeckConfigValues } from '../types'
import { cacheFile, coldFacts, ownColdFacts, parseCacheState } from './cache-guard'
import { claudeDir } from './config'
import { economyOn, fileId, logAction } from './economy'
import { appendLine, logError } from './health-log'
import { runAtRoot } from './run'

// A hung disk must not hold the prompt for the engine's 30 s.
const MOVE = { timeoutMs: 5000 }

// The inbox files this process still owes a prompt: held under an earlier session id (a /clear, a resume), or a
// claimed file whose messages could not go back.
const owed = new Set<string>()
// The files claimed by a prompt of this process: no crash leftovers.
const claimed = new Set<string>()
// This process's inbox steps, one after another: a claim never lands inside an append.
let inboxQueue: Promise<unknown> = Promise.resolve()

function queued<T>(step: () => Promise<T>): Promise<T> {
  const run = inboxQueue.then(step)
  inboxQueue = run.catch(() => undefined)
  return run
}

/** This session's name in Claude Code's process registry: the newest updatedAt's for `id`, '' when none. */
export function sessionName(files: { sessionId?: string; name?: string; updatedAt?: number }[], id: string): string {
  let best = ''
  let bestAt = -1
  for (const file of files) {
    if (file.sessionId !== id) continue
    const at = typeof file.updatedAt === 'number' ? file.updatedAt : 0
    if (at > bestAt) {
      bestAt = at
      best = typeof file.name === 'string' ? file.name : ''
    }
  }
  return best
}

/** The in block's reply marker: a message carrying it is never replied to, so two cold sessions do not loop. */
export const HOLD_MARKER = '[deck cold-hold]'

/** One entry of <claude dir>/sessions/<pid>.json, Claude Code's process registry, as far as deck reads it. */
export type DeckSessionFile = { name?: unknown; sessionId?: unknown; pid?: unknown; status?: unknown; messagingSocketPath?: unknown; updatedAt?: unknown }

/** Every readable object in <claude dir>/sessions/*.json; an unreadable or bad file is skipped. */
export async function readSessions($: EngineInterface, claude: string): Promise<DeckSessionFile[]> {
  const dir = `${claude}/sessions`
  const entries = await $.fs.list(dir).catch(() => [])
  // Only the .json files: the folder also holds each process's .key file.
  const files = await Promise.all(
    entries
      .filter(entry => entry.kind === 'file' && entry.name.endsWith('.json'))
      .map(entry =>
        $.fs
          .read(`${dir}/${entry.name}`)
          .then(text => JSON.parse(text) as unknown)
          .catch(() => undefined),
      ),
  )
  return files.filter((file): file is DeckSessionFile => typeof file === 'object' && file !== null && !Array.isArray(file))
}

/** The one session `to` names (a name, with a trailing ` [ref]` stripped, or `uds:<socket>`); none for no match or several. */
export function peerTarget(to: string, files: DeckSessionFile[]): DeckSessionFile & { sessionId: string } | undefined {
  const bare = to.replace(/ \[\w+\]$/, '')
  const hits = files.filter(
    file => typeof file.sessionId === 'string' && ((typeof file.name === 'string' && file.name === bare) || (typeof file.messagingSocketPath === 'string' && `uds:${file.messagingSocketPath}` === bare)),
  )
  return hits.length === 1 ? (hits[0] as DeckSessionFile & { sessionId: string }) : undefined
}

/**
 * For `session.send`: when the switch is On and the model sends to one idle session of this machine
 * whose cache is cold over the bar, the refusal; otherwise none (pass). A broken gate logs and passes.
 */
export async function coldPeerOut($: EngineInterface, e: SessionSendInput, values: DeckConfigValues): Promise<SessionSendResult | undefined> {
  if (!economyOn(values, 'coldPeerOut') || e.origin.kind !== 'model') return undefined
  try {
    const claude = await claudeDir($)
    const target = peerTarget(e.to, await readSessions($, claude))
    if (target === undefined || target.status === 'busy') return undefined
    const file = cacheFile(claude, target.sessionId)
    const text = await $.fs.exists(file).then(found => (found ? $.fs.read(file) : undefined))
    const facts = coldFacts(parseCacheState(text), Date.now() / 1000, undefined, undefined, Number(values['economy.coldGuardMinTokens']))
    if (facts === undefined) return undefined
    await logAction($, { agent: 'main', feature: 'coldPeerOut', tool: '', before_chars: 0, after_chars: 0, tokens: facts.tokens, ttl: facts.ttl, target: target.sessionId, choice: 'block' })
    const name = typeof target.name === 'string' ? target.name : e.to
    return {
      isDelivered: false,
      reason: `Not sent: ${name}'s prompt cache is cold (TTL ${facts.ttl}, ~${Math.round(facts.tokens / 1000)}K tokens); this message would re-cache its whole context. Do not retry. Write the result to a file or an issue, or tell your user.`,
    }
  } catch (err) {
    logError($, `deck: the cold peer block out: ${err}`)
    return undefined
  }
}

type HeldMessage = { time: string; text: string }
type Held = { inbox: string; files: string[]; messages: HeldMessage[] }

/** A held file's messages; its bad lines are skipped, said once per file. */
function parseHeld($: EngineInterface, file: string, text: string): HeldMessage[] {
  const messages: HeldMessage[] = []
  let bad = 0
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let raw: Partial<Record<keyof HeldMessage, unknown>> | null = null
    try {
      raw = JSON.parse(line)
    } catch {
      // Counted below.
    }
    if (typeof raw?.time === 'string' && typeof raw.text === 'string') messages.push({ time: raw.time, text: raw.text })
    else bad += 1
  }
  if (bad > 0) logError($, `deck: the held peer messages: ${bad} bad line(s) skipped in ${file}`)
  return messages
}

/**
 * Claims this session's held files, each renamed first so no other prompt or process reads it too: the inbox file,
 * a crashed process's claimed file, and what this process owes. None without a file; a file that fails stays for the next prompt.
 */
async function claimHeld($: EngineInterface): Promise<Held | undefined> {
  const dir = `${await claudeDir($)}/claude-deck/inbox`
  if (!(await $.fs.exists(dir))) return undefined
  const id = fileId(await $.session.id())
  const inbox = `${dir}/${id}.jsonl`
  // shortcut: with 1 session open in 2 processes, the other's claimed file passes for a crash leftover while its prompt goes out; put an owner in the name when that bites.
  const files = (await $.fs.list(dir))
    .filter(entry => entry.kind === 'file')
    .map(entry => `${dir}/${entry.name}`)
    .filter(file => !claimed.has(file) && (file === inbox || file.startsWith(`${dir}/${id}.claim-`) || owed.has(file)))
  const held: Held = { inbox, files: [], messages: [] }
  for (const file of files) {
    try {
      // .jsonl: the 30-day cleanup finds a claimed file too.
      const mine = `${dir}/${id}.claim-${crypto.randomUUID()}.jsonl`
      const moved = await runAtRoot($, ['mv', '-f', '--', file, mine], MOVE)
      if (moved.exitCode !== 0) {
        // Gone: another process claimed it first.
        if (await $.fs.exists(file)) throw new Error(moved.stderr.trim() || `mv: exit code ${moved.exitCode}`)
        owed.delete(file)
        continue
      }
      owed.delete(file)
      owed.add(mine)
      held.messages.push(...parseHeld($, mine, await $.fs.read(mine)))
      owed.delete(mine)
      claimed.add(mine)
      held.files.push(mine)
    } catch (err) {
      logError($, `deck: the held peer messages: ${file}: ${err}`)
    }
  }
  held.messages.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))
  return held.files.length === 0 ? undefined : held
}

/** Deletes the claimed files; one that stays is never delivered again by this process. */
async function dropClaimed($: EngineInterface, held: Held): Promise<void> {
  const rm = await runAtRoot($, ['rm', '-f', '--', ...held.files], MOVE)
  if (rm.exitCode !== 0) throw new Error(rm.stderr.trim() || `rm: exit code ${rm.exitCode}`)
  for (const file of held.files) claimed.delete(file)
}

/** Puts a refused prompt's messages back in the inbox file, after any held meanwhile; when that fails the claimed files stay for the next prompt. */
async function giveBack($: EngineInterface, held: Held): Promise<void> {
  try {
    await appendLine($, held.inbox, held.messages.map(one => `${JSON.stringify(one)}\n`).join(''))
  } catch (err) {
    for (const file of held.files) {
      claimed.delete(file)
      owed.add(file)
    }
    throw err
  }
  owed.add(held.inbox)
  await dropClaimed($, held)
}

/**
 * For every `prompt.submit` that goes out: `next`, with the held peer messages in the context of a prompt that starts
 * its own turn. They are deleted once the prompt entered, and go back when it was refused. A failure here is logged, and
 * the prompt goes out as it came.
 * shortcut: Esc before the first reply pulls the prompt back, and the messages are only in that 1 request; keep the claimed files until the first reply when that bites.
 */
export async function deliverHeld($: EngineInterface, e: PromptSubmitInput, next: (e: PromptSubmitInput) => Promise<PromptSubmitResult>): Promise<PromptSubmitResult> {
  // Queued behind the running turn: the user can still pull it back (Up), and its context is then lost.
  if (e.turnId !== undefined) return next(e)
  const failed = (err: unknown) => logError($, `deck: the held peer messages: ${err}`)
  const held = await queued(() => claimHeld($)).catch((err: unknown) => {
    failed(err)
    return undefined
  })
  if (held === undefined) return next(e)
  // Bad lines alone: nothing to deliver.
  if (held.messages.length === 0) {
    await queued(() => dropClaimed($, held)).catch(failed)
    return next(e)
  }
  const lead = `Held while this session's prompt cache was cold, from another Claude session, not from the user (${held.messages.length} messages, oldest first):`
  const note = [lead, ...held.messages.map(one => `[${one.time}]\n${one.text}`)].join('\n\n')
  let entered = false
  try {
    const result = await next({ ...e, context: [...(e.context ?? []), note] })
    entered = result.drop === undefined
    return result
  } finally {
    await queued(() => (entered ? dropClaimed($, held) : giveBack($, held))).catch(failed)
  }
}

/** Whom to answer a held message: the envelope's `from`, else its `from-name`; none without an envelope. */
export function replyTo(text: string): string | undefined {
  const tag = /<cross-session-message\s[^>]*>/.exec(text)?.[0]
  if (tag === undefined) return undefined
  return /\sfrom="([^"]+)"/.exec(tag)?.[1] ?? /\sfrom-name="([^"]+)"/.exec(tag)?.[1]
}

/**
 * For `session.receive`: when the switch is On and a peer session's message reaches this main
 * conversation while its cache is cold over the bar, holds it in <claude dir>/claude-deck/inbox and
 * tells the sender; otherwise, or when the inbox cannot take it, none (pass).
 */
export async function coldPeerIn($: EngineInterface, e: SessionReceiveInput, values: DeckConfigValues): Promise<SessionReceiveResult | undefined> {
  // A cross-session message: `peer` (another session's model) or `peer-send-message`; a team mailbox `peer` carries `teammate`.
  const peer = e.origin.kind === 'peer-send-message' || (e.origin.kind === 'peer' && !('teammate' in e.origin))
  if (!economyOn(values, 'coldPeerIn') || !peer || e.agentId !== undefined) return undefined
  const facts = await ownColdFacts($, values)
  if (facts === undefined) return undefined
  const [claude, id] = await Promise.all([claudeDir($), $.session.id()])
  const dir = `${claude}/claude-deck/inbox`
  const file = `${dir}/${fileId(id)}.jsonl`
  // Never drop a message that could not be saved: it passes on instead.
  const saved = await queued(() => appendLine($, file, `${JSON.stringify({ time: new Date().toISOString(), text: e.text })}\n`)).then(
    () => {
      owed.add(file)
      return true
    },
    (err: unknown) => {
      logError($, `deck: the cold peer block in could not hold a message: ${err}`)
      return false
    },
  )
  if (!saved) return undefined
  $.ui.toast('Peer message held: cache cold. It goes in with your next prompt.')
  await logAction($, { agent: 'main', feature: 'coldPeerIn', tool: '', before_chars: 0, after_chars: 0, tokens: facts.tokens, ttl: facts.ttl, choice: 'block' })
  const to = e.text.includes(HOLD_MARKER) ? undefined : replyTo(e.text)
  if (to === undefined) {
    $.ui.log('deck: the cold peer block in held a message with no sender to tell', { to: 'debug' })
  } else {
    // Not awaited: the reply must not hold up the delivery hook; its failure is only logged.
    void (async () => {
      const name = sessionName((await readSessions($, claude)) as { sessionId?: string; name?: string; updatedAt?: number }[], id) || 'the receiver'
      const sent = await $.session.send({ to, text: `${HOLD_MARKER} ${name}'s cache is cold; your message is delivered with its next prompt. Do not resend.` })
      if (!sent.isDelivered) logError($, `deck: the cold peer block in's reply: ${sent.reason}`)
    })().catch((err: unknown) => logError($, `deck: the cold peer block in's reply: ${err}`))
  }
  return { consumed: `cold cache: held in ${file}` }
}
