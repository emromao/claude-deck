// The command catalog of a Herdr terminal: the session's slash commands and leader keys in 1 JSON file,
// which the terminal label deck.catalog names, so a program outside the session can offer them.
import type { CommandInfo, EngineInterface } from 'claude-code'

import { cacheHome } from './config'
import { LEADER, LEADER_KEYS } from './leader'
import { ensureDir, PRIVATE_FILE, runAtRoot, writeWhole } from './run'

export const CATALOG_LABEL = 'deck.catalog'
// A Herdr terminal id: a plain name, never a path step or an option.
export const TERMINAL_ID = /^[A-Za-z0-9_][A-Za-z0-9/_-]*$/
const QUICK = { timeoutMs: 1000 }

// Set by an interactive session start, cleared by its end: anywhere else the catalog does nothing.
let active = false
// The path this process set as the label; undefined until hc says yes.
let labelled: string | undefined
let busy = false
let listFailed = false

/** Pure: the catalog file's text for these commands, plus the leader keys. */
export function catalogText(commands: readonly CommandInfo[]): string {
  const entries: Record<string, unknown>[] = commands.map(({ name, description, source, plugin }) => ({
    id: 'cmd:' + name,
    kind: 'command',
    name,
    description,
    source,
    ...(plugin === undefined ? {} : { plugin }),
    ...(source === 'plugin' && (plugin === 'deck' || name.startsWith('deck:')) ? { deck: true } : {}),
  }))
  for (const { key, hint } of LEADER_KEYS)
    entries.push({ id: 'key:' + key, kind: 'key', name: hint[0]!.toUpperCase() + hint.slice(1), description: LEADER + ' ' + key, deck: true, keys: [LEADER, key] })
  return JSON.stringify({ version: 1, entries }) + '\n'
}

/** Pure: the catalog file of a terminal, or undefined for a cache dir or a terminal id it refuses. */
export function catalogPath(cache: string | undefined, terminal: string | undefined): string | undefined {
  if (cache === undefined || !cache.startsWith('/') || terminal === undefined || !TERMINAL_ID.test(terminal)) return undefined
  return cache + '/claude-deck/catalog/' + terminal.replaceAll('/', '_') + '.json'
}

async function place($: EngineInterface): Promise<{ terminal: string; path: string } | undefined> {
  const terminal = await $.env.get('HC_TERMINAL_ID')
  const path = catalogPath(await cacheHome($), terminal)
  return path === undefined || terminal === undefined ? undefined : { terminal, path }
}

/** An interactive session starts: turn the catalog on for this process, then publish. */
export async function startCatalog($: EngineInterface): Promise<void> {
  active = true
  labelled = undefined
  listFailed = false
  await publishCatalog($)
}

/** Write the file when it differs from the disk, then set the label when this process has not set it. */
export async function publishCatalog($: EngineInterface): Promise<void> {
  if (!active || busy) return
  busy = true
  try {
    const at = await place($)
    if (at === undefined) return
    const { terminal, path } = at
    let commands: CommandInfo[]
    try {
      commands = await $.command.list()
    } catch (err: unknown) {
      if (!listFailed) $.ui.log(`deck: the command catalog: ${err}`, { to: 'debug' })
      listFailed = true
      return
    }
    const text = catalogText(commands)
    const disk = await $.fs.read(path).catch(() => undefined)
    let touched = false
    if (text !== disk && active) {
      touched = true
      // Made empty and 0600 before the label names it; a reader takes an empty file as no list.
      if (!(await $.fs.exists(path))) {
        await ensureDir($, path.slice(0, path.lastIndexOf('/')))
        await runAtRoot($, ['sh', ...PRIVATE_FILE, path], QUICK)
      }
      await writeWhole($, path, text)
    }
    if (active && labelled !== path) {
      touched = true
      // No hc, or one that fails: no line, the next publish tries again.
      const ran = await runAtRoot($, ['hc', 'label', terminal, CATALOG_LABEL + '=' + path], QUICK).catch(() => undefined)
      if (ran?.exitCode === 0) labelled = path
    }
    // A drop during this publish may have removed the file and label before this write or label landed.
    if (!active && touched) {
      labelled = undefined
      await removeCatalog($, at)
    }
  } finally {
    busy = false
  }
}

/** Remove the label and the file, and turn the catalog off. */
export async function dropCatalog($: EngineInterface): Promise<void> {
  if (!active) return
  active = false
  labelled = undefined
  const at = await place($)
  if (at === undefined) return
  await removeCatalog($, at)
}

/** Clears the label and removes the file, in parallel: the session end's hook budget is 1.5 s. */
async function removeCatalog($: EngineInterface, at: { terminal: string; path: string }): Promise<void> {
  await Promise.all([
    runAtRoot($, ['hc', 'label', at.terminal, CATALOG_LABEL + '='], QUICK).catch(() => undefined),
    runAtRoot($, ['rm', '-f', '--', at.path], QUICK).catch(() => undefined),
  ])
}
