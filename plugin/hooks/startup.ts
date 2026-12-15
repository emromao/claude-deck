import type { EngineInterface } from 'claude-code'

import { buildAgents } from './agent-build'
import { scanAgents } from './agents'
import { startConfigWatch } from './applied'
import { migrateRmRf } from './claude'
import { claudeDir, configPath } from './config'
import { migrateColdGuard, migrateCompactAsk, migrateLoopHandoff, migrateShorten } from './contextmon-config'
import { dropOldLogs, fileId, trimLog } from './economy'
import { readManaged, startForcedWatch } from './forced'
import { logError } from './health-log'
import { startHealthWatch } from './health-run'
import { applyLeaderFirstStart } from './leader-apply'
import { startChecks } from './hooks-tab'
import { staleTurnFiles } from './metrics'
import { startModelEconWatch } from './model-econ'
import { scanPicker } from './model-picker'
import { refreshRules } from './rules'
import { runAtRoot } from './run'
import { startScriptSuggestWatch } from './script-suggest'
import { applyStatus } from './statusline'
import { dropOldTemp } from './temp-sweep'
import { loadTurns } from './turns'
import { sweepWorktrees } from './worktree-sweep'

/** One startup sweep of session files older than 30 days; this session stays. */
export async function sweepStartup($: EngineInterface): Promise<void> {
  const [home, id, config] = await Promise.all([$.env.get('HOME'), $.session.id(), claudeDir($)])
  const cache = `${home}/.cache/claude-deck`
  const own = `${fileId(id)}.jsonl`
  const old: string[] = []
  const now = Date.now()
  for (const dir of [`${cache}/turns`, `${cache}/metrics`, `${config}/claude-deck/keepalive`, `${config}/claude-deck/inbox`]) {
    const entries = await $.fs.list(dir).catch(() => [])
    const names = staleTurnFiles(entries, now, 30)
    old.push(...names.filter(name => name !== own).map(name => `${dir}/${name}`))
  }
  if (old.length === 0) return
  const rm = await runAtRoot($, ['rm', '-f', '--', ...old])
  if (rm.exitCode !== 0) throw new Error(`rm exit ${rm.exitCode}: ${rm.stderr.trim()}`)
}

// Each job keeps its own scheduling and error handling; no drawing is needed to run the list.
export function startupJobs($: EngineInterface, cwd: string): (() => void | Promise<void>)[] {
  // Whether deck's config file was there before this start's own config writes (the leader keys).
  let snapshot: Promise<boolean> | undefined
  const existing = (): Promise<boolean> => (snapshot ??= configPath($).then(path => $.fs.exists(path)))
  return [
    () => void Promise.all([existing(), readManaged($)])
      .then(([existing, managed]) => migrateRmRf($, managed, existing))
      .catch(err => logError($, `deck: the recursive delete rows: ${err}`)),
    // deck's config file in every open session, and what this process applied of the settings (the restart mark).
    () => void startConfigWatch($),
    // One toast naming the claude rows a higher scope forces or makes inert, then one per row that becomes so later.
    () => startForcedWatch($),
    // The shared health run: a tick now, then one a minute; its problems draw the band's warning line.
    () => startHealthWatch($),
    // The model economics job, detached: a start now, then one an hour.
    () => startModelEconWatch($),
    // The script suggestions scan, detached: a check now, then one an hour; it runs once a day.
    () => startScriptSuggestWatch($),
    () => startChecks($, cwd),
    () => void applyStatus($).catch(err => logError($, `deck: the status line: ${err}`)),
    // The 3 old compact suggestion values, once, into the contextmon plugin's config file.
    () => void migrateCompactAsk($).catch(err => logError($, `deck: the compact suggestion's move to contextmon: ${err}`)),
    () => void migrateColdGuard($).catch(err => logError($, `deck: the cold-send guard's move to contextmon: ${err}`)),
    () => void migrateLoopHandoff($).catch(err => logError($, `deck: the loop handoff's move to contextmon: ${err}`)),
    () => void migrateShorten($).catch(err => logError($, `deck: the trim's move to contextmon: ${err}`)),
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
    // A reload or a resume: the earlier replies' metrics lines come back from the turns file.
    () => void loadTurns($).catch(err => logError($, `deck: the kept metrics lines: ${err}`)),
    () => sweepStartup($).catch(err => logError($, `deck: the old session files: ${err}`)),
    () => void dropOldLogs($).catch(err => logError($, `deck: the economy logs: ${err}`)),
    () => void trimLog($).catch(err => logError($, `deck: the economy log trim: ${err}`)),
    () => void dropOldTemp($).catch(err => logError($, `deck: the temp files sweep: ${err}`)),
    () => void sweepWorktrees($).catch(err => logError($, `deck: the worktree sweep: ${err}`)),
    // The Leader keys row's one-time On, at the first start with no stored value.
    () => void (async () => {
      if ((await $.env.get('CLAUDE_CODE_SESSION_KIND')) === 'bg') return
      // After the snapshot: this write would make a fresh install look existing to the recursive delete rows.
      await existing().catch(() => undefined)
      await applyLeaderFirstStart($)
    })().catch(err => logError($, `deck: the leader keys first start: ${err}`)),
  ]
}
