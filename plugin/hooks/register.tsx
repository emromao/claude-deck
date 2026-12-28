// deck's event hooks: the guards, the status line facts, the panel, the card and the keepalive.
// The chat layout and the metrics line are the chat-layout plugin's; no code here calls it.
import { atom, read } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { advisorSessionEnd, advisorTurnDone, promptAdvisor, switchContext } from './advisor'
import { registerAgents } from './agents'
import { endConfigWatch } from './applied'
import { registerBashGuard } from './bash-guard-hook'
import { cacheOffGuard, noteTurnStart } from './cache-guard'
import { refreshCacheState, registerCacheState } from './cache-state'
import { keepSpendFresh, registerCard, startCard } from './card'
import { claudeDir, DEFAULT_CONFIG, freshConfig, loadConfig, staleConfig, transcriptPath } from './config'
import { registerEconomy } from './economy'
import { logError } from './health-log'
import { registerHooksTab, turnToast } from './hooks-tab'
import { registerHaikuCap } from './haiku-cap'
import { registerIdleCompact } from './idle-compact'
import { registerKeepalive } from './keepalive'
import { registerStepUsage } from './step-usage'
import { registerPanel } from './panel'
import { coldPeerIn, coldPeerOut, deliverHeld, readSessions, sessionName } from './peer-guard'
import { blockFastAtStart, registerModelBlock } from './model-block'
import { PIN_ROW, registerPin } from './pin'
import { registerSpendGuard, startTurn } from './spend-guard'
import { registerSelect, submitSelect } from './select'
import { dropFacts, STATUS_GREP, setFacts, statusFromGrep } from './statusline'
import { startupJobs } from './startup'
import { type GrepTail, grepTail } from './transcript'
import { runAtRoot } from './run'
import { dropCatalog, publishCatalog, startCatalog } from './catalog'
import { registerScriptHint } from './script-hint'
import { registerStoppedHolder } from './stopped-holder'
import { registerWakeSources } from './wake-sources'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

const READ_TIMEOUT_MS = 5000

// How long after each prompt the status facts are read again: the transcript's
// entries are written after the prompt.submit hook returns, so the once-a-second
// reader picks them up.
const STATUS_MS = 5000
// Until when the status facts are due.
let statusUntil = 0
// The newest status read: an older read that ends later drops its answer, so a stale mode or
// ultracode never overwrites a newer one.
let statusGeneration = 0
// The status tick runs once per module: a /reload-plugins that changed nothing keeps the old one.
let statusTimer = false
// The transcript reads already said cut (debug log).
const cutSaid = new Set<string>()

// Each line-local transcript grep's output so far, by its name: a read greps only the rows since (grepTail).
const tails = new Map<string, GrepTail>()

/** `argv` (a line-local grep, no file) over `path`, as a whole run answers it, reading only the bytes the last read of `name` did not. */
async function grepNew($: EngineInterface, name: string, path: string, argv: readonly string[], init: Parameters<typeof runAtRoot>[2]) {
  const size = await $.fs.stat(path).then(
    one => one.size,
    () => undefined,
  )
  const { read, held } = await grepTail(args => runAtRoot($, args, init), size, tails.get(name), path, argv)
  if (held === undefined) tails.delete(name)
  else tails.set(name, held)
  return read
}

/** Says once in the debug log that a transcript read was cut at the output cap and not used. */
function sayCut($: EngineInterface, what: string): void {
  if (cutSaid.has(what)) return
  cutSaid.add(what)
  $.ui.log(`deck: the ${what}: the transcript read passed the output cap; the last values stay`, { to: 'debug' })
}

/** This session's name in <claude dir>/sessions/<pid>.json, Claude Code's process registry. */
async function agentName($: EngineInterface, id: string): Promise<string> {
  const files = await readSessions($, await claudeDir($).catch(() => ''))
  return sessionName(files as { sessionId?: string; name?: string; updatedAt?: number }[], id)
}

/**
 * The permission mode and the ultracode keyword, read from the transcript: each
 * human prompt's entry carries its permissionMode, and a workflow keyword request
 * (alt+w) is written right after the prompt it applies to — the classic hooks that
 * carried the mode before never run beneath cc-plugin-sec-default (a user-tier
 * plugin bypasses them, and each skip queued a task notification). A grep exit 1
 * (no match yet) is not an error. Errors go to the debug log, never to the
 * transcript: these reads run every second.
 */
async function readStatusFacts($: EngineInterface): Promise<void> {
  const generation = ++statusGeneration
  const path = await transcriptPath($)
  if (path === undefined) return
  const read = await grepNew($, 'status', path, ['grep', ...STATUS_GREP], { timeoutMs: READ_TIMEOUT_MS })
  if (generation !== statusGeneration) return
  // grep's 1 is no match.
  if (read.exitCode > 1) throw new Error(`grep exit ${read.exitCode}: ${read.stderr.trim()}`)
  // A cut read lacks the newest prompts: the facts already set stay.
  if (read.isStdoutTruncated) return sayCut($, 'status facts')
  const found = statusFromGrep(read.stdout)
  await setFacts($, { ultracode: found.ultracode, ...(found.mode === undefined ? {} : { mode: found.mode }) })
}

/** Reads the status facts when they are due, said in the debug log when it fails. */
function readStatusWhenDue($: EngineInterface): void {
  void readStatusFacts($).catch(err => $.ui.log(`deck: the status facts: ${err}`, { to: 'debug' }))
}

/** The status line's session name, read again at each main-loop turn's end. */
async function noteName($: EngineInterface): Promise<void> {
  await setFacts($, { name: await agentName($, await $.session.id()) })
}

export const register: Register = on => {
  // The settings panel's band button, /deck command handler and pane.
  registerPanel(on)
  // The agents section's rules: the model at each spawn, the effort at each Agent call.
  registerAgents(on)
  // The hooks tab's /toast; its switched checks run from this file's session.start and turn.complete.
  registerHooksTab(on)
  // The bash command guards: outermost, sees the command as typed (before cmd-diet rewrites it).
  registerBashGuard(on)
  // The spend guard first: its tool.call wraps every other, so a stopped turn runs none of them.
  registerSpendGuard(on)
  // Each subagent request's usage, then the Haiku cap that reads it.
  registerStepUsage(on)
  registerHaikuCap(on)
  registerEconomy(on)
  // Block fast mode and Block opusplan: outside the pin, so a refused /fast or /model never reaches it.
  registerModelBlock(on)
  // The model and effort pin: every model request's pair, and the settings.json values a /effort or /model saved put back.
  registerPin(on)
  // The cache state file the keepalive, the idle compaction and the cold guards read.
  registerCacheState(on)
  registerKeepalive(on)
  registerIdleCompact(on)
  registerWakeSources(on)
  registerStoppedHolder(on)
  // The made scripts' Bash hook: a use record, or one note on a copy; inside the economy hook (first is outermost).
  registerScriptHint(on)
  // The prompt selection's hooks and band: each reads the config atom itself (readLayout fills
  // `layout` only for fullscreen drawings, and these hooks and the band run in every screen),
  // the band drawing beside the deck menu label.
  registerSelect(on)
  // The CPU and RAM card wraps another plugin's rows only when deck loads before it (managed list order; first is outermost).
  registerCard(on)
  // The cache-off block and prompt advisor run before the selection; neither failure holds the prompt back.
  on('prompt.submit', async ($, e, next) => {
    await freshConfig($).catch((err: unknown) => logError($, `deck: the config after a /clear: ${err}`))
    const stopped = await read($, CONFIG)
      .then(({ values }) => cacheOffGuard($, e, values))
      .catch((err: unknown) => {
        logError($, `deck: the cache-off block: ${err}`)
        return undefined
      })
    if (stopped !== undefined) return stopped
    const advised = await read($, CONFIG)
      .then(({ values }) => promptAdvisor($, e, values))
      .catch((err: unknown) => {
        logError($, `deck: the prompt advisor: ${err}`)
        return undefined
      })
    if (advised !== undefined) return advised
    const switched = switchContext()
    // The prompt goes out: the spend guard's turn starts here when a person typed it.
    await startTurn($, e).catch((err: unknown) => logError($, `deck: the spend guard turn: ${err}`))
    await submitSelect($, e.origin?.kind === 'composer').catch((err: unknown) => logError($, `deck: the selection: ${err}`))
    // The mode and the keyword are read from the transcript once it holds this prompt's entries.
    statusUntil = Date.now() + STATUS_MS
    return deliverHeld($, switched === undefined ? e : { ...e, context: [...(e.context ?? []), switched] }, next)
  })
  // The cold peer block out: the model's SendMessage to an idle peer whose cache is cold is refused.
  on('session.send', async ($, e, next) => {
    const refused = await read($, CONFIG)
      .then(({ values }) => coldPeerOut($, e, values))
      .catch((err: unknown) => {
        logError($, `deck: the cold peer block out: ${err}`)
        return undefined
      })
    return refused ?? next(e)
  })
  // The cold peer block in: a peer's message for this cold session is held in its inbox file until the next prompt.
  on('session.receive', async ($, e, next) => {
    const held = await read($, CONFIG)
      .then(({ values }) => coldPeerIn($, e, values))
      .catch((err: unknown) => {
        logError($, `deck: the cold peer block in: ${err}`)
        return undefined
      })
    return held ?? next(e)
  })
  on('session.end', async ($, e, next) => {
    void dropFacts($, e.sessionId).catch(err => logError($, `deck: the status line: ${err}`))
    advisorSessionEnd(e.reason)
    // A /clear or a resume goes on in this process with no session.start: the config is read again.
    if (e.reason === 'clear' || e.reason === 'resume') staleConfig()
    if (e.reason !== 'clear' && e.reason !== 'resume') await dropCatalog($).catch((err: unknown) => $.ui.log(`deck: the command catalog: ${err}`, { to: 'debug' }))
    await endConfigWatch($, e.reason)
    return next(e)
  })
  on('session.start', async ($, e, next) => {
    const config = await loadConfig($).catch((err: unknown) => ({ warning: `the config did not load: ${err}` }))
    if (config.warning !== '') logError($, `deck: the config: ${config.warning}`)
    // Block fast mode: fastMode off and its launch env name in settings.json, after the config load so the row reads its value.
    void blockFastAtStart($)
    for (const job of startupJobs($, e.cwd)) void job()
    void refreshCacheState($)
    // A resumed session's facts: its transcript already carries the mode and the keyword.
    readStatusWhenDue($)
    void $.session
      .id()
      .then(id => agentName($, id))
      .then(name => setFacts($, { name }))
      .catch(err => logError($, `deck: the status line: ${err}`))
    if (!statusTimer) {
      statusTimer = true
      $.clock.every(1000, () => {
        if (Date.now() < statusUntil) readStatusWhenDue($)
        // A print run aborts the scan at its exit, before a month's first scan can finish.
        if (e.isInteractive) void keepSpendFresh($).catch(err => logError($, `deck: the spend file: ${err}`))
      })
    }
    if (e.isInteractive) startCard($)
    // Each on its own: one refused name leaves the others registered.
    for (const command of [
      { name: 'deck', description: 'Open the deck settings panel' },
      { name: 'toast', description: 'Show a toast at the top right: /toast <text>' },
    ])
      await $.command.register(command).catch(err => logError($, `deck: the /${command.name} command: ${err}`))
    // After the registers: the first list holds deck's own commands.
    if (e.isInteractive) void startCatalog($).catch((err: unknown) => $.ui.log(`deck: the command catalog: ${err}`, { to: 'debug' }))
    return next(e)
  })
  // A main-loop turn's end: the cache guard's turn, the catalog, the advisor, the toast and the status facts.
  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      noteTurnStart(e.durationMs)
      void publishCatalog($).catch((err: unknown) => $.ui.log(`deck: the command catalog: ${err}`, { to: 'debug' }))
      // After a prompt advisor Switch: /model and /effort, so Claude Code's own display follows the pin.
      void read($, CONFIG)
        .then(({ values }) => advisorTurnDone($, values[PIN_ROW] === true))
        .catch((err: unknown) => logError($, `deck: the prompt advisor: ${err}`))
      void noteName($).catch(err => logError($, `deck: the status line: ${err}`))
      void turnToast($, e.durationMs).catch(() => undefined)
      // The mode or the keyword may have changed with this turn's prompt.
      readStatusWhenDue($)
    }
    return next(e)
  })
}
