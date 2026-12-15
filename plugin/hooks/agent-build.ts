import type { EngineInterface } from 'claude-code'

import { logError } from './health-log'
import { runAtRoot } from './run'

// The builder writes 2 small files; 30 s covers a slow disk with room to spare.
const BUILD_TIMEOUT_MS = 30_000

/**
 * Builds deck's coder agents into the plugin folder: `python3 <root>/bin/build-agents.py <root>`
 * merges each agent's local file into the shipped generic one and rewrites only files deck wrote
 * before. Each warning or error is one stderr line (`build-agents: ...`), logged one by one to the
 * health log; a non-zero exit throws nothing, so the session start goes on and the old agent files
 * stand. A builder that cannot even start (no python3, a timeout) lands here through the rejection
 * the register's catch logs.
 */
export async function buildAgents($: EngineInterface): Promise<void> {
  const root = $.plugin.root
  const ran = await runAtRoot($, ['python3', `${root}/bin/build-agents.py`, root], { timeoutMs: BUILD_TIMEOUT_MS })
  for (const line of ran.stderr.split('\n')) {
    if (line.startsWith('build-agents: ')) logError($, `deck: the agent build: ${line}`)
  }
}
