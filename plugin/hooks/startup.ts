import type { EngineInterface } from 'claude-code'

import { buildAgents } from './agent-build'
import { scanAgents } from './agents'
import { startConfigWatch } from './applied'
import { carryEffort } from './claude'
import { claudeDir, isObject } from './config'
import { dropOldLogs, fileId, staleTurnFiles, trimLog } from './economy'
import { startForcedWatch } from './forced'
import { logError } from './health-log'
import { startHealthWatch } from './health-run'
import { applyLeaderFirstStart } from './leader-apply'
import { startChecks } from './hooks-tab'
import { startModelEconWatch } from './model-econ'
import { scanPicker } from './model-picker'
import { refreshRules } from './rules'
import { readOrNone, runAtRoot } from './run'
import { startScriptSuggestWatch } from './script-suggest'
import { parseObject } from './settings-file'
import { LEFT_TEMP, STATE_ROWS, type StateRow } from './state-registry'
import { writeHints } from './statusline'
import { dropOldTemp } from './temp-sweep'
import { sweepWorktrees } from './worktree-sweep'

/**
 * The checkout guard's state folders (shared-checkout.py) with no change in 30 days, unless the registry names a session
 * that may still run: its pid is in use, or this process cannot tell (no pid, another pid namespace, a registry that does not read).
 * shortcut: a dead session's pid in use by another process keeps its folder; compare pid_start if such folders pile up.
 */
async function dropOldCheckouts($: EngineInterface, root: string): Promise<void> {
  // find runs in /: a relative dir would name another folder.
  if (!root.startsWith('/')) return
  const stale = (one: { mtimeMs: number }) => Date.now() - one.mtimeMs > 30 * 86_400_000
  const old = (await $.fs.list(root).catch(() => [])).filter(one => one.kind === 'dir' && /^[0-9a-f]{40}$/.test(one.name) && stale(one))
  if (old.length === 0) return
  const link = await runAtRoot($, ['readlink', '/proc/self/ns/pid']).catch(() => undefined)
  const space = link?.exitCode === 0 ? link.stdout.trim() : undefined
  const gone: string[] = []
  for (const { name } of old) {
    const dir = `${root}/${name}`
    const seen = await $.fs.list(`${dir}/seen`).catch(() => [])
    if (!seen.every(stale)) continue
    const registry = parseObject(await readOrNone($, `${dir}/sessions.json`).catch(() => ''))
    if (registry === undefined) continue
    const ended = await Promise.all(Object.values(registry).map(async one =>
      isObject(one) && typeof one.pid === 'number' && space !== undefined && one.pid_ns === space && !(await $.fs.exists(`/proc/${one.pid}`).catch(() => true))))
    if (ended.every(Boolean)) gone.push(dir)
  }
  if (gone.length === 0) return
  // find checks the age again, so a session that starts there now keeps its fresh files; the guard's lock is an empty folder and stays.
  for (const args of [['-type', 'f', '-mmin', '+43200', '-delete'], ['-type', 'd', '-empty', '!', '-name', 'sessions.lock', '-delete']]) {
    const run = await runAtRoot($, ['find', ...gone, ...args])
    if (run.exitCode !== 0) throw new Error(`find exit ${run.exitCode}: ${run.stderr.trim()}`)
  }
}

/**
 * One startup sweep of old session files: the registry's 'startup' rows (state-registry.ts), the temp files a write left
 * beside settings.json and the checkout guard's folders; this session's stay.
 */
export async function sweepStartup($: EngineInterface): Promise<void> {
  const [id, config, home] = await Promise.all([$.session.id(), claudeDir($), $.env.get('HOME')])
  const own = fileId(id)
  const old: string[] = []
  const now = Date.now()
  // writeWhole puts its temp file where a linked settings.json lands.
  const settings = (await $.fs.stat(`${config}/settings.json`, { resolve: true }).catch(() => undefined))?.realPath
  const beside = new Set([config, settings?.slice(0, settings.lastIndexOf('/')) || config])
  const rowsOf = (base: StateRow['base'], root: string) => STATE_ROWS.flatMap((row): [dir: string, days: number, names: RegExp][] =>
    row.sweep === 'startup' && row.base === base && typeof row.days === 'number' ? [[row.folder === '' ? root : `${root}/${row.folder}`, row.days, row.names]] : [])
  const folders = [
    ...rowsOf('config', `${config}/claude-deck`),
    ...[...beside].map((dir): [string, number, RegExp] => [dir, 1, LEFT_TEMP]),
    ...(home ? rowsOf('cache', `${home}/.cache/claude-deck`) : []),
  ]
  for (const [dir, days, wanted] of folders) {
    const entries = await $.fs.list(dir).catch(() => [])
    const names = staleTurnFiles(entries, now, days, [''])
    old.push(...names.filter(name => wanted.test(name) && name !== own && !name.startsWith(`${own}.`)).map(name => `${dir}/${name}`))
  }
  if (old.length > 0) {
    const rm = await runAtRoot($, ['rm', '-f', '--', ...old])
    if (rm.exitCode !== 0) throw new Error(`rm exit ${rm.exitCode}: ${rm.stderr.trim()}`)
  }
  await dropOldCheckouts($, `${config}/claude-deck/sessions`)
}

// Each job keeps its own scheduling and error handling; no drawing is needed to run the list.
export function startupJobs($: EngineInterface, cwd: string): (() => void | Promise<void>)[] {
  return [
    // deck's config file in every open session, and what this process applied of the settings (the restart mark).
    () => void startConfigWatch($),
    // A level saved for the model before this release's one goes to the new id too.
    () => void carryEffort($).catch(err => logError($, `deck: the effort levels: ${err}`)),
    // One toast naming the claude rows a higher scope forces or makes inert, then one per row that becomes so later.
    () => startForcedWatch($),
    // The shared health run: a tick now, then one a minute; its problems draw the band's warning line.
    () => startHealthWatch($),
    // The model economics job, detached: a start now, then one an hour.
    () => startModelEconWatch($),
    // The script suggestions scan, detached: a check now, then one an hour; it runs once a day, sooner after a failed scan.
    () => startScriptSuggestWatch($),
    () => startChecks($, cwd),
    () => void writeHints($).catch(err => logError($, `deck: the status line hints: ${err}`)),
    // A deck upgrade's rule files replace the ones it wrote before; a changed file stays.
    () => void refreshRules($).catch(err => logError($, `deck: the rule files: ${err}`)),
    // deck's coder agents, rebuilt into the plugin folder: a changed local file lands here.
    // The scan follows the build, so a model or an effort from a local head reaches the spawn rules.
    () => void buildAgents($)
      .catch(err => logError($, `deck: the agent build: ${err}`))
      .then(() => scanAgents($))
      .catch(err => logError($, `deck: the agent files: ${err}`)),
    // The model picker's entries, for the agents tab's model list.
    () => void scanPicker($).catch(err => logError($, `deck: the model picker: ${err}`)),
    () => sweepStartup($).catch(err => logError($, `deck: the old session files: ${err}`)),
    () => void dropOldLogs($).catch(err => logError($, `deck: the economy logs: ${err}`)),
    () => void trimLog($).catch(err => logError($, `deck: the economy log trim: ${err}`)),
    () => void dropOldTemp($).catch(err => logError($, `deck: the temp files sweep: ${err}`)),
    () => void sweepWorktrees($).catch(err => logError($, `deck: the worktree sweep: ${err}`)),
    // The Leader keys row's one-time On, at the first start with no stored value.
    () => void (async () => {
      if ((await $.env.get('CLAUDE_CODE_SESSION_KIND')) === 'bg') return
      await applyLeaderFirstStart($)
    })().catch(err => logError($, `deck: the leader keys first start: ${err}`)),
  ]
}
