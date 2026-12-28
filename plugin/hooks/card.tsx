// The CPU and RAM card at the top right of the fullscreen chat (switch layout.loadCard): a 2 s tick
// reads /proc/stat and /proc/meminfo, and one transcript row on screen, the owner, draws the card.
// Which rows are on screen comes from the card's own tracker (Sites), fed by its own row hook from
// each drawing's onScreen, so it needs no other plugin's row hooks.
// With layout.spendCard On, a second line shows today's and the month's API $ from spend.txt, and
// the models with no price from spend-unpriced.txt; economy/spend-scan.py writes both. deck's 1 s
// status tick (register.tsx) keeps spend.txt fresh, card On or Off: the statusbar plugin reads it too.
import { atom, memberOf, read } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import { claudeDir, DEFAULT_CONFIG } from './config'
import { logError } from './health-log'
import { cardLines, cardText, cpuPercent, cpuSample, localDay, ramPercent, spendText, unpricedIds } from './load'
import type { CpuSample } from './load'
import { persist } from './redraw'
import { runAtRoot } from './run'
import { Sites } from './scroll'
import type { Timer } from 'claude-code'

const TICK_MS = 2000
const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)
const CARD = { plugin: 'deck', key: 'card' } as const
// The rows the card tracks.
const ROWS = ['UserMessage', 'AssistantMessage', 'ToolUse', 'ToolResult', 'ToolGroup', 'CommandOutput', 'TurnDuration', 'InfoNotice'] as const
// A scroll makes the rows at the viewport's edges report within one pass; an owner silent this
// long while another row reports may have left in a jump without its `null`.
const SILENT_MS = 250
// spend.txt older than this starts the scanner; the age is checked at most this often.
const SPEND_FRESH_MS = 60_000
// A month's first full scan reads every transcript of the month: minutes.
const SCAN_TIMEOUT_MS = 600_000

// Module state on purpose: a reload rebuilds it from the next drawings.
let owner: string | undefined
let latest = ''
// The card text and spend line of the last tick that redrew.
let shown = ''
let last: CpuSample | undefined
let redraws = 0
let failSaid = false
let started = false
let timer: Timer | undefined
// The switch last seen Off: only an Off, then On starts the ticks again after a failed read.
let switchSeenOff = false
let spend = ''
let spendCheckedAt = 0
let scanning = false
let scanFailSaid = false
// The rows on screen, by `<component>:<requestId>`.
const sites = new Sites()

/** The switch: the card shows, and /proc is read, unless layout.loadCard is false. */
export const cardOn = (values: Record<string, unknown>) => values['layout.loadCard'] !== false

/** The spend line shows only on a shown card, with layout.spendCard On. */
export const spendOn = (values: Record<string, unknown>) => cardOn(values) && values['layout.spendCard'] === true

/** Starts the spend scanner, not awaited; one at a time from this process (the scanner's lock covers other ones). */
function startScan($: EngineInterface): void {
  scanning = true
  void runAtRoot($, ['python3', `${$.plugin.root}/economy/spend-scan.py`], { timeoutMs: SCAN_TIMEOUT_MS })
    .then(ran => {
      if (ran.exitCode !== 0) throw new Error(ran.stderr.trim() || `exit code ${ran.exitCode}`)
    })
    .catch((err: unknown) => {
      if (!scanFailSaid) logError($, `deck: the spend scan failed: ${err}`)
      scanFailSaid = true
    })
    .finally(() => {
      scanning = false
    })
}

/** Starts the scanner when spend.txt is missing or older than SPEND_FRESH_MS; from an interactive session's 1 s status tick. */
export async function keepSpendFresh($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  if (scanning || now - spendCheckedAt < SPEND_FRESH_MS) return
  spendCheckedAt = now
  const age = await $.fs.stat(`${await claudeDir($)}/claude-deck/spend.txt`).then(
    stat => now - stat.mtimeMs,
    () => Infinity,
  )
  if (age > SPEND_FRESH_MS) startScan($)
}

/** The spend line from spend.txt ('' when missing, malformed or of another day) and spend-unpriced.txt (missing: none). */
async function readSpend($: EngineInterface, values: Record<string, unknown>): Promise<void> {
  if (!spendOn(values)) {
    spend = ''
    return
  }
  const dir = `${await claudeDir($)}/claude-deck`
  const [file, unpriced] = await Promise.all(['spend.txt', 'spend-unpriced.txt'].map(name => $.fs.read(`${dir}/${name}`).catch(() => undefined)))
  spend = spendText(file, localDay(), values['layout.spendTokens'] === true, unpricedIds(unpriced))
}

/** Redraws one row (a Sites id, `<component>:<requestId>`): its member's write redraws it alone. */
async function redraw($: EngineInterface, id: string | undefined): Promise<void> {
  if (id !== undefined) await persist($, () => $.state.set({ ...CARD, id: id.slice(id.indexOf(':') + 1) }, ++redraws))
}

/** Redraws the owner; the row on screen that reported last becomes the owner when the old one is gone. */
async function redrawOwner($: EngineInterface, sites: Sites): Promise<void> {
  if (owner !== undefined && sites.when(owner) === undefined) owner = undefined
  owner ??= sites.newest()
  await redraw($, owner)
}

function later($: EngineInterface, work: () => Promise<void>): void {
  $.clock.after(1, () => void work().catch(err => logError($, `deck: the CPU and RAM card: ${err}`)))
}

/** A failed read hides the card, said once, and stops the ticks (no /proc to retry forever). */
async function failedRead($: EngineInterface, sites: Sites, err: unknown): Promise<void> {
  if (!failSaid) logError($, `deck: the CPU and RAM card is hidden: ${err}`)
  failSaid = true
  last = undefined
  timer?.cancel()
  timer = undefined
  if (latest !== '') {
    latest = ''
    shown = ''
    await redrawOwner($, sites)
  }
}

async function tick($: EngineInterface, sites: Sites): Promise<void> {
  // Off: no reads; the owner already dropped the card when the switch changed (it reads the config).
  const values = (await read($, CONFIG)).values
  if (!cardOn(values)) {
    last = undefined
    latest = ''
    shown = ''
    spend = ''
    switchSeenOff = true
    return
  }
  let stat: string
  let mem: string
  let text: string
  try {
    ;[stat, mem] = await Promise.all([$.fs.read('/proc/stat'), $.fs.read('/proc/meminfo')])
    const now = cpuSample(stat)
    const before = last
    last = now
    if (!before) return
    // A meminfo without MemTotal is a failed read too, like no /proc.
    text = cardText(cpuPercent(before, now), ramPercent(mem))
  } catch (err) {
    await failedRead($, sites, err)
    return
  }
  latest = text
  await readSpend($, values).catch(() => {
    spend = '' // no HOME: no claude dir to read
  })
  const drawn = `${latest}\n${spend}`
  // An owner that left the screen: another row must take the card, changed or not.
  if (drawn === shown && owner !== undefined && sites.when(owner) !== undefined) return
  await redrawOwner($, sites)
  shown = drawn
}

/** One first sample, then the ticks; the card row's drawing calls this again after a stop. */
function arm($: EngineInterface, sites: Sites): void {
  later($, () => tick($, sites)) // the first sample, so the first card comes one tick after the start
  timer = $.clock.every(TICK_MS, () => void tick($, sites).catch(err => logError($, `deck: the CPU and RAM card: ${err}`)))
}

/**
 * Starts the card's tick, from deck's session.start (one hook per event without a matcher). A
 * /reload-plugins that changed the module cancels the old timer and fires session.start again; one
 * that changed nothing keeps the old module, its timer and its config.
 */
export function startCard($: EngineInterface): void {
  // A session.start that finds this module's timer still running starts no second one.
  if (started) return
  started = true
  arm($, sites)
}

/** The card's wrap of each tracked row: it records the row's place, then draws the card on its owner. */
export function registerCard(on: On): void {
  on('ui.render', { component: ROWS }, async ($, e, next) => {
    const tree = await next(e)
    if (e.surface !== 'terminal' || !e.viewport?.isFullscreen) return tree
    const id = `${e.component}:${e.requestId}`
    sites.see(id, { part: 0 }, e.props.onScreen)
    // No time: off screen.
    const when = sites.when(id)
    if (e.props.onScreen == null || when === undefined) {
      // The card leaves with this row: give it to another row now, not at the next tick.
      if (owner === id) {
        owner = undefined
        later($, () => redrawOwner($, sites))
      }
      return tree
    }
    // The reads subscribe this row: a tick's write to its member, or a switch change, redraws it.
    await read($, memberOf(CARD, e))
    const values = (await read($, CONFIG)).values
    const switchOn = cardOn(values)
    // Off, then On, is what restarts the ticks after a failed read stopped them; a failed read's
    // own redraw (the switch never went Off) starts nothing.
    if (!switchOn) switchSeenOff = true
    else if (switchSeenOff && timer === undefined) {
      switchSeenOff = false
      arm($, sites)
    }
    // This row takes the card when no row holds it, or the owner went silent.
    const held = owner === undefined ? undefined : sites.when(owner)
    if (held === undefined || held < when - SILENT_MS) {
      const old = owner
      owner = id
      // The old owner, if still on screen, drops its copy of the card.
      if (old !== undefined && old !== id) later($, () => redraw($, old))
    }
    if (id !== owner || !switchOn || latest === '') return tree
    const { Box, Text } = $.ui.resolve(e)
    // Absolute: takes no room and moves nothing. A box above the viewport is moved down whole onto
    // its top row; the empty first row leaves row 0 to the prompt Claude Code pins there when scrolled up.
    return (
      <Box flexDirection="column">
        {tree}
        <Box position="absolute" top={-10000} right={1} flexDirection="column">
          <Box height={1} />
          {cardLines(latest, spendOn(values) ? spend : '').map((line, i) => (
            <Text key={String(i)} inverse>
              {line}
            </Text>
          ))}
        </Box>
      </Box>
    )
  })
}
