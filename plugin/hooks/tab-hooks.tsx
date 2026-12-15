// The hooks tab: its switches, the loop over its list entries (the read-only Matchers row draw on the health tab now, tab-health.tsx; the reads stay in hooks-tab.ts).
import type { EngineInterface } from 'claude-code'

import { claudeJsonOf } from './config'
import { withServers } from './hooks-tab'
import { labelWidth } from './grid'
import { DECK_LIST } from './list'
import { rowsOf } from './panel-kit'
import type { Kit } from './panel-kit'
import { mcpOfClaudeJson } from './home-read'

// The hooks tab's note.
export const HOOKS_NOTE = 'Off on a fresh install. Keep a hook Off here when a managed hook already runs it.'

/** The hooks tab's rows. */
export async function drawHooks($: EngineInterface, kit: Kit): Promise<void> {
  const { body, config, heading, drawRows, Text } = kit
  body.push(heading('head-hooks', 'Hooks'))
  body.push(
    <Text key="hooks-note" dimColor wrap="truncate-end">
      {HOOKS_NOTE}
    </Text>,
  )
  const [claude, home, cwd] = await Promise.all([
    $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined),
    $.env.get('HOME').catch(() => undefined),
    $.session.cwd().catch(() => undefined),
  ])
  const userPath = claudeJsonOf({ CLAUDE_CONFIG_DIR: claude, HOME: home })
  // shortcut: plugin MCP servers are not listed, add them when a user asks
  const names = (await Promise.all([
    mcpOfClaudeJson($, userPath, 'user'),
    mcpOfClaudeJson($, cwd ? `${cwd}/.mcp.json` : undefined, 'project'),
  ])).flatMap(one => one.names)
  const entries = DECK_LIST.filter(one => one.section === 'hooks').map(one => withServers(one, names, config.values[one.key]))
  const width = labelWidth(entries.map(one => one.label))
  drawRows(rowsOf(entries.filter(one => one.part !== 'Web search'), config.values, 'hooks'), width, entries)
  body.push(heading('head-web-search', 'Web search'))
  drawRows(rowsOf(entries.filter(one => one.part === 'Web search'), config.values, 'hooks'), width, entries)
}
