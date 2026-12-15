// The cold peer blocks: a peer message to an idle session whose prompt cache expired makes it
// re-cache its whole context. The out block refuses the model's SendMessage to such a peer; the in
// block holds a peer message for this cold session in an inbox file. The cache state is the status
// line's, as the cache guard reads it.
import type { EngineInterface, SessionReceiveInput, SessionReceiveResult, SessionSendInput, SessionSendResult } from 'claude-code'

import type { DeckConfigValues } from '../types'
import { cacheFile, coldFacts, ownColdFacts, parseCacheState } from './cache-guard'
import { claudeDir } from './config'
import { economyOn, fileId, logAction } from './economy'
import { appendLine, logError } from './health-log'
import { sessionName } from './metrics'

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
  const saved = await appendLine($, file, `${JSON.stringify({ time: new Date().toISOString(), text: e.text })}\n`).then(
    () => true,
    (err: unknown) => {
      logError($, `deck: the cold peer block in could not hold a message: ${err}`)
      return false
    },
  )
  if (!saved) return undefined
  $.ui.toast(`Peer message held: cache cold. Inbox: ${file}`)
  await logAction($, { agent: 'main', feature: 'coldPeerIn', tool: '', before_chars: 0, after_chars: 0, tokens: facts.tokens, ttl: facts.ttl, choice: 'block' })
  const to = e.text.includes(HOLD_MARKER) ? undefined : replyTo(e.text)
  if (to === undefined) {
    $.ui.log('deck: the cold peer block in held a message with no sender to tell', { to: 'debug' })
  } else {
    // Not awaited: the reply must not hold up the delivery hook; its failure is only logged.
    void (async () => {
      const name = sessionName((await readSessions($, claude)) as { sessionId?: string; name?: string; updatedAt?: number }[], id) || 'the receiver'
      const sent = await $.session.send({ to, text: `${HOLD_MARKER} ${name}'s cache is cold; your message waits in its inbox for its user. Do not resend.` })
      if (!sent.isDelivered) logError($, `deck: the cold peer block in's reply: ${sent.reason}`)
    })().catch((err: unknown) => logError($, `deck: the cold peer block in's reply: ${err}`))
  }
  return { consumed: `cold cache: held in ${file}` }
}
