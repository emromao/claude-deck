// The runaway-spend guard (economy rows "Spend soft bar" and "Spend hard bar"): the turn's spend is the
// session's cost since the last prompt a person typed, main and its subagents. A tool call past a bar waits on one
// question in the main session (ask() below has its text). No answer before the waiting agent's prompt
// cache expires: past the soft bar the turn goes on, past the hard bar it stops. A stop refuses every
// later tool call of the turn. Interactive sessions only; any failure lets the call run.
import { atom, read } from 'claude-code'
import type { EngineInterface, On, PromptSubmitInput, ToolCallInput } from 'claude-code'

import { ownCacheFacts } from './cache-guard'
import { DEFAULT_CONFIG, watchConfig } from './config'
import { logAction } from './economy'
import { logError } from './health-log'
import { setAgent } from './run'
import { sentByHc } from './run-visible'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

export const SPEND_HEADER = 'Spend'
export const WAIT_TEXT = 'Spend question open: retry after the answer'
// A call that waits on another call's question holds no $ call of its own: the engine cuts its hook at
// 10 s and the tool runs unchecked, so it is refused first.
export const WAIT_MS = 8_000
// The wait ends this long before the waiting agent's cache expires: 1 min of a 5m TTL, 5 min of a longer one.
const WAIT_OF_TTL: Record<Ttl, number> = { '5m': 240_000, '30m': 1_500_000, '1h': 3_300_000 }

type Ttl = '5m' | '30m' | '1h'
type Outcome = 'continue' | 'stop' | 'auto-continue' | 'auto-stop'
// One turn: its session id, the cost at its prompt, the next ask at each bar (0: that bar off), each bar's step, the stop text once stopped.
type Turn = { session: string; base: number; soft: number; hard: number; softStep: number; hardStep: number; stopped?: string }

// One flag per process: a /clear or a resume changes the session id, never whether a person is at the prompt.
let interactive = false
let turn: Turn | undefined
// The open question, shared by every call that crosses a bar while it is open; and when its wait ends (clock ms).
let asking: Promise<void> | undefined
let waitEnd = 0
// Each agent's last model request (clock ms), 'main' for the main loop.
const lastStep = new Map<string, number>()

/** How long a question may wait under a cache of `ttl`. */
export function waitMs(ttl: Ttl): number {
  return WAIT_OF_TTL[ttl]
}

/** When a question opened at `now` stops waiting: the agent's cache expiry, from its last request `last`, less the margin. */
export function deadline(last: number | undefined, now: number, ttl: Ttl): number {
  return (last ?? now) + waitMs(ttl)
}

/** Bar `at` raised by `by` until it is over `spend`. */
export function stepPast(at: number, by: number, spend: number): number {
  return spend < at ? at : at + by * (Math.floor((spend - at) / by) + 1)
}

/** Dollars as the question and the stop text show them: whole dollars bare, else 2 decimals. */
export function money(usd: number): string {
  return Number.isInteger(usd) ? String(usd) : usd.toFixed(2)
}

export function stopText(bar: number): string {
  return `Operator stop: turn spend $${money(bar)}. Report the state and end the turn.`
}

/** A bar row's value: a positive dollar amount, else 0 (that bar off). */
function bar(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** Notes a model request of agent `agentId` (main when none): its cache's TTL counts from here. */
export function noteStep($: EngineInterface, agentId: string | undefined): void {
  void $.clock.now().then(t => setAgent(lastStep, agentId ?? 'main', t), () => undefined)
}

/** Turn `t` on the bar rows as they are now: a changed row (0: off) replaces its bar, an unchanged one keeps its raised bar. */
function followRows(t: Turn, values: Readonly<Record<string, unknown>>): void {
  const soft = bar(values['economy.spendSoft'])
  const hard = bar(values['economy.spendHard'])
  if (soft !== t.softStep) t.soft = t.softStep = soft
  if (hard !== t.hardStep) t.hard = t.hardStep = hard
}

/** Whether `spend` is at or past bar `at`; never for a bar that is off (0). */
function past(at: number, spend: number): boolean {
  return at > 0 && spend >= at
}

/**
 * Whether prompt `e` starts a new spend turn: a person typed it, here or through Remote Control, and no agent did
 * through `hc send`. With no turn `running` in this session any prompt does, so an unattended session has a guard.
 */
export function startsTurn(e: Pick<PromptSubmitInput, 'text' | 'origin'>, running: boolean): boolean {
  const kind = e.origin?.kind
  return !running || kind === 'bridge' || (kind === 'composer' && !sentByHc(e.text))
}

/**
 * For every `prompt.submit` that goes out: when it starts a turn (startsTurn) in an interactive session, the spend
 * counts from the cost now; the stop and the stepped bars of the turn before are gone.
 */
export async function startTurn($: EngineInterface, e: PromptSubmitInput): Promise<void> {
  if (!interactive) {
    turn = undefined
    return
  }
  // A new session id (a /clear, a resume) has no turn yet: its cost counts from another base.
  const session = await $.session.id()
  if (!startsTurn(e, turn?.session === session)) return
  turn = undefined
  const [usage, { values }] = await Promise.all([$.session.usage(), read($, CONFIG)])
  const usd = usage.cost?.usd
  if (usd === undefined) return
  const soft = bar(values['economy.spendSoft'])
  const hard = bar(values['economy.spendHard'])
  if (soft > 0 || hard > 0) turn = { session, base: usd, soft, hard, softStep: soft, hardStep: hard }
}

/** The TTL of agent `agentId`'s cache: main's from its cache state, a subagent's from the Subagent cache setting; 5m when unknown. */
async function ttlOf($: EngineInterface, agentId: string | undefined): Promise<Ttl> {
  if (agentId === undefined) {
    const ttl = (await ownCacheFacts($)).state?.ttl
    return ttl === '1h' || ttl === '30m' ? ttl : '5m'
  }
  const env = await $.env.get('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL').catch(() => undefined)
  const set = env ?? (await $.settings.read({ key: 'subagentPromptCacheTtl' }).catch(() => undefined))
  return set === '1h' ? '1h' : '5m'
}

/** The question's source, for a subagent's call: its type and description. */
async function source($: EngineInterface, agentId: string | undefined): Promise<string> {
  if (agentId === undefined) return ''
  const agent = (await $.agent.list().catch(() => [])).find(one => one.id === agentId)
  return agent === undefined ? ` (asked by subagent ${agentId})` : ` (asked by subagent ${agent.type}: ${agent.description})`
}

/** Asks once for turn `t` at `spend`, past the hard bar when `hard`, and applies the answer: a stop or the stepped bars. */
async function ask($: EngineInterface, e: ToolCallInput, t: Turn, spend: number, hard: boolean): Promise<void> {
  const [ttl, who, now] = await Promise.all([ttlOf($, e.agentId), source($, e.agentId), $.clock.now()])
  waitEnd = deadline(lastStep.get(e.agentId ?? 'main'), now, ttl)
  const at = hard ? t.hard : t.soft
  // No answer: the wait ran out (the dialog hook below), the dialog was dismissed, or free text under Other.
  const answer = await $.ui.ask(`Turn spend $${spend.toFixed(2)} since your last prompt, subagents included${who}: continue?`, { options: ['Continue', 'Stop'], header: SPEND_HEADER }).then(
    a => (a === 'Continue' ? 'continue' : a === 'Stop' ? 'stop' : undefined),
    () => undefined,
  )
  // The rows can change while the question is open (followRows): a hard bar turned off or raised no longer stops the turn.
  const outcome: Outcome = answer ?? (hard && past(t.hard, spend) ? 'auto-stop' : 'auto-continue')
  if (outcome === 'stop' || outcome === 'auto-stop') t.stopped = stopText(at)
  else {
    if (hard && t.hard > 0) t.hard = stepPast(t.hard, t.hardStep, spend)
    if (t.soft > 0) t.soft = stepPast(t.soft, t.softStep, spend)
    if (outcome === 'auto-continue') $.ui.log(`deck spend guard: no answer before the cache expiry; turn spend $${spend.toFixed(2)}, continued${t.soft > 0 ? `; next ask at $${money(t.soft)}` : ''}.`)
  }
  void logAction($, { agent: e.agentId ?? 'main', feature: hard ? 'spendHard' : 'spendSoft', tool: e.tool, before_chars: 0, after_chars: 0, choice: outcome, usd: Math.round(spend * 100) / 100 })
}

/** The refusal for call `e` of turn `t`, or none: the call runs. */
async function check($: EngineInterface, e: ToolCallInput, t: Turn): Promise<string | undefined> {
  // A waiter is refused WAIT_MS after the hook started, however often it loops.
  const started = await $.clock.now()
  for (;;) {
    if (t.stopped !== undefined) return t.stopped
    const usd = (await $.session.usage()).cost?.usd
    if (usd === undefined || turn !== t) return undefined
    const spend = usd - t.base
    const hard = past(t.hard, spend)
    if (!hard && !past(t.soft, spend)) return undefined
    if (asking === undefined) {
      asking = ask($, e, t, spend, hard).finally(() => (asking = undefined))
      await asking
      continue
    }
    // A waiter: the shared answer, or a refusal before the hook budget cuts it.
    const shared = asking
    const ms = started + WAIT_MS - (await $.clock.now())
    if (ms <= 0) return WAIT_TEXT
    let timer: { cancel: () => void } | undefined
    const late = new Promise<'late'>(resolve => (timer = $.clock.after(ms, () => resolve('late'))))
    const r = await Promise.race([shared.then(() => 'answered' as const), late]).finally(() => timer?.cancel())
    if (r === 'late') return WAIT_TEXT
  }
}

/** Registers the guard: the interactive mark, the tool calls it checks and the timer on its own dialog. */
export function registerSpendGuard(on: On): void {
  // Each config load or save, also one while a question is open.
  watchConfig('spend-guard', values => {
    if (turn !== undefined) followRows(turn, values)
  })
  // A /clear or a resume starts again with the same flag.
  for (const isInteractive of [true, false]) {
    on('session.start', { isInteractive }, async (_$, e, next) => {
      interactive = isInteractive
      return next(e)
    })
  }
  on('tool.call', async ($, e, next) => {
    const t = turn
    if (t === undefined) return next(e)
    // A stopped turn runs no tool at all; before a stop, a person's question costs nothing.
    if (t.stopped !== undefined) return { deny: t.stopped }
    if (e.tool === 'AskUserQuestion') return next(e)
    const deny = await check($, e, t).catch((err: unknown) => {
      logError($, `deck: the spend guard: ${err}`)
      return undefined
    })
    return deny === undefined ? next(e) : { deny }
  })
  // The guard's own dialog closes at its wait's end: settling here abandons the dialog beneath, so
  // $.ui.ask rejects and the guard goes on (soft) or stops (hard).
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    if (asking === undefined || e.agentId !== undefined || e.questions[0]?.header !== SPEND_HEADER) return next(e)
    let timer: { cancel: () => void } | undefined
    const pending = next(e)
    // Past the wait nobody awaits the abandoned dialog: its rejection is not an error.
    pending.catch(() => undefined)
    let ms: number
    try {
      ms = Math.max(0, waitEnd - (await $.clock.now()))
    } catch (err) {
      // Fail open: the dialog stays open, as with no guard.
      logError($, `deck: the spend guard's dialog timer: ${err}`)
      return pending
    }
    const late = new Promise<'late'>(resolve => (timer = $.clock.after(ms, () => resolve('late'))))
    try {
      const r = await Promise.race([pending, late])
      return r === 'late' ? { deny: 'deck spend guard: no answer before the cache expiry' } : r
    } finally {
      timer?.cancel()
    }
  })
}
