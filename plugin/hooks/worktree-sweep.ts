// The claude tab's Cleanup merged and Cleanup leftover worktrees rows at work: at most once a day per
// repo (a stamp per git common dir), at session start, deck starts worktree/worktree_clean.py sweep
import { atom, read } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import { claudeDir, DEFAULT_CONFIG } from './config'
import { runAtRoot, stampDue, stampNow } from './run'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)
const DAY_MS = 86_400_000

/**
 * When either cleanup row allows work, finds the repo of the session's cwd and, unless the stamp file
 * says it was swept in the last 24 h, starts the sweep detached: it removes the worktrees the rows'
 * ages allow (worktree/worktree_clean.py, which fails open and logs every removal and why an idle worktree stays). A failure only logs
 * (register's catch): session start never waits for it, and no git fetch and no push runs.
 */
const DETACH = 'if command -v setsid >/dev/null 2>&1; then setsid -f "$@" </dev/null >/dev/null 2>&1; else nohup "$@" </dev/null >/dev/null 2>&1 & fi'

export async function sweepWorktrees($: EngineInterface): Promise<void> {
  const values = (await read($, CONFIG)).values
  const merged = String(values['cleanup.mergedWorktrees'])
  const leftover = String(values['cleanup.leftoverWorktrees'])
  if (merged === 'no' && leftover === 'no') return
  // Before the stamp check: the stamp is keyed by the git common dir, which only rev-parse gives.
  const run = await runAtRoot($, ['git', '-C', await $.session.cwd(), 'rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (run.exitCode !== 0) return
  const common = run.stdout.trim()
  // The main checkout is the common dir without its /.git; anything else is no normal repo layout.
  if (!common.endsWith('/.git')) return
  const root = await claudeDir($)
  // A relative dir would put the session folder's stamp in reach of the write.
  if (!root.startsWith('/')) throw new Error(`the config dir ${root} is not absolute`)
  // One stamp per git common dir: every worktree of the repo shares it; a char outside [A-Za-z0-9._-] is an _.
  const stamp = `${root}/claude-deck/worktree-sweep/${common.replace(/[^A-Za-z0-9._-]/g, '_')}.stamp`
  if (!(await stampDue($, stamp, DAY_MS))) return
  // The sh redirect gives the detached sweep /dev/null, not the engine's pipes: run returns at once,
  // and a sweep that outlives the session never writes to a closed pipe. Arguments stay positional.
  const swept = await runAtRoot($, ['sh', '-c', DETACH, 'sh', 'python3', `${$.plugin.root}/worktree/worktree_clean.py`, 'sweep', '--repo', common.slice(0, -'/.git'.length), '--merged', merged, '--leftover', leftover])
  if (swept.exitCode !== 0) throw new Error(`worktree_clean.py sweep: exit ${swept.exitCode}: ${swept.stderr.trim()}`)
  // Set only once the sweep started: a failed start is tried again at the next session start.
  await stampNow($, stamp)
}
