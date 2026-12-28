// A tools Run row's command, on screen: in a Herdr terminal a new tab of the same space starts `claude`
// with it at once (no Enter); elsewhere, or when the tab does not open, it goes in the prompt box.
// The tab wait follows open_herdr of deck/skills/escalate/open.sh.
import type { EngineInterface } from 'claude-code'

import { TERMINAL_ID } from './catalog'
import { logError } from './health-log'
import { runAtRoot } from './run'
import { parseObject } from './settings-file'
import { fillPrompt } from './tools-tab'

const TAB_ID = /^tb[0-9a-f]{32}$/
const SPACE_ID = /^sp[0-9a-f]{32}$/
// 20 polls of pollMs (500 ms), 10 s. The window writes `where` once it shows the terminal;
// a live tab showed `where` and no herdr.seen (2026-11-30), so `where` is the signal.
const POLLS = 20
// Each hc call gives up after 2 s (the engine's default is 30 s): 20 polls take 10 s when hc answers at once, 50 s at most.
const HC = { timeoutMs: 2000 }
// A runVisible call is between its first hc call and its end.
let opening = false

/** A new Herdr tab id: `tb` and 32 lowercase hex digits. */
export function newTabId(): string {
  let id = 'tb'
  while (id.length < 34) id += Math.floor(Math.random() * 16).toString(16)
  return id
}

/** The `hc get <id> --json` reply; undefined on a failed run or bad JSON. */
async function terminalInfo($: EngineInterface, id: string): Promise<Record<string, unknown> | undefined> {
  const ran = await runAtRoot($, ['hc', 'get', id, '--json'], HC).catch(() => undefined)
  return ran === undefined || ran.exitCode !== 0 ? undefined : parseObject(ran.stdout)
}

/** Whether `hc send` typed the prompt `text` for another agent: its `<hc from="...">` tag leads the text. */
export function sentByHc(text: string): boolean {
  // Claude Code wraps a long paste in a pasted_content tag.
  return /^\s*(?:<pasted_content id="[^"]*">\s*)?<hc from="/.test(text)
}

/** Whether another program gave this Herdr terminal the prompt `text`: `hc send` typed it (sentByHc),
 *  the terminal has a parent, or its start command holds the prompt (`hc run --no-parent ... claude
 *  "<task>"`). False outside Herdr or when hc fails. */
export async function openedForTask($: EngineInterface, text: string): Promise<boolean> {
  const terminal = await $.env.get('HC_TERMINAL_ID').catch(() => undefined)
  if (terminal === undefined || !TERMINAL_ID.test(terminal)) return false
  if (sentByHc(text)) return true
  const info = await terminalInfo($, terminal)
  const task = text.trim()
  return typeof info?.parent === 'string' || (Array.isArray(info?.argv) && info.argv.some(arg => typeof arg === 'string' && arg.trim() === task))
}

/** One label of a terminal; undefined on a failed `hc get` or no such label. */
async function label($: EngineInterface, id: string, key: string): Promise<unknown> {
  const labels = (await terminalInfo($, id))?.labels
  return typeof labels === 'object' && labels !== null ? (labels as Record<string, unknown>)[key] : undefined
}

/** Runs `/<command>` where the user sees it: a new Herdr tab of this terminal's space when HC_TERMINAL_ID is set,
 *  else the prompt box (fillPrompt). A tab that fails to start or to show is logged, toasted and falls back to the prompt.
 *  A call while another opens its tab does nothing. */
export async function runVisible($: EngineInterface, paneId: string, command: string, opts: { tabId?: string; pollMs?: number } = {}): Promise<void> {
  const { tabId = newTabId(), pollMs = 500 } = opts
  const terminal = await $.env.get('HC_TERMINAL_ID').catch(() => undefined)
  if (terminal === undefined || !TERMINAL_ID.test(terminal)) return fillPrompt($, paneId, '/' + command)
  const fallback = (reason: string): Promise<void> => {
    logError($, `deck: the Herdr tab did not open: ${reason}`)
    $.ui.toast('deck: the Herdr tab did not open, the command is in the prompt')
    return fillPrompt($, paneId, '/' + command)
  }
  if (!TAB_ID.test(tabId)) return fallback('bad tab id')
  // One Run at a time: a second press while a tab opens (up to 10 s) would start a second claude.
  if (opening) return
  opening = true
  try {
    const got = await runAtRoot($, ['hc', 'get', terminal, '--json'], HC).catch((err: unknown) => String(err))
    if (typeof got === 'string') return await fallback(`hc get failed: ${got}`)
    if (got.exitCode !== 0) return await fallback(`hc get exited ${got.exitCode}`)
    const labels = parseObject(got.stdout)?.labels
    const space = typeof labels === 'object' && labels !== null ? (labels as Record<string, unknown>)['herdr.space'] : undefined
    if (typeof space !== 'string' || !SPACE_ID.test(space)) return await fallback('no herdr.space label on this terminal')
    const cwd = await $.session.cwd().catch(() => undefined)
    const name = 'deck-run-' + tabId.slice(2, 10)
    const argv = ['hc', 'run', '--bg', '--keep', '--no-parent', '--name', name, ...(cwd ? ['--cwd', cwd] : []), '--label', 'herdr.space=' + space, '--label', 'herdr.tab=' + tabId, '--', 'claude', '/' + command]
    // The hidden terminal may have started claude already (a timed-out hc run too): it goes, so the command runs once, in the prompt.
    const drop = async (reason: string): Promise<void> => {
      await runAtRoot($, ['hc', 'kill', name], HC).catch(() => undefined)
      await runAtRoot($, ['hc', 'rm', name], HC).catch(() => undefined)
      return fallback(reason)
    }
    const ran = await runAtRoot($, argv, HC).catch((err: unknown) => String(err))
    if (typeof ran === 'string') return await drop(`hc run failed: ${ran}`)
    if (ran.exitCode !== 0) return await drop(`hc run exited ${ran.exitCode}`)
    for (let poll = 0; typeof (await label($, name, 'where')) !== 'string'; poll++) {
      if (poll === POLLS - 1) return await drop('the tab did not show')
      await new Promise(done => setTimeout(done, pollMs))
    }
    void $.ui.close({ id: paneId }).catch(err => logError($, `deck: the panel did not close: ${err}`))
    $.ui.toast(`deck: /${command} runs in a new Herdr tab`)
  } finally {
    opening = false
  }
}
