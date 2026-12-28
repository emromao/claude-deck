// The hooks tab's behaviours in the mod, each behind its switch (Off by default): a toast at a
// turn's end, a toast naming the http MCP servers that do not answer at start, and the shared
// checkout guard's toast (its command hooks are hooks/shared-checkout.py); register.tsx's own
// session.start and turn.complete call them (one hook per event and module). /toast is always on.
// read-only Matchers row reads the settings files' hooks blocks through matcherFaults.
// Of ~/.claude.json and .mcp.json only the server names and urls are read; only names are shown.
import { atom, read } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import type { DeckConfigValues, DeckSetting } from '../types'
import { claudeDir, claudeJsonOf, DEFAULT_CONFIG, isMcpServerName, isObject } from './config'
import { parseObject } from './settings-file'
import { durationText } from './stop'
import { runAtRoot } from './run'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

const PROBE_MS = 3000 // milliseconds one MCP probe may take before its server counts as down
// The answers that come from a gateway in front of a server that is down.
const DOWN_STATUSES: readonly number[] = [502, 503, 504]
const TOAST_MS = 8000 // milliseconds the /toast and warning toasts stay
export const SECOND_SESSION = 'Second session in this checkout: the agent was told to use a worktree'


/** True for an enabled switch or a non-built-in search tool. */
export function hookOn(values: DeckConfigValues, name: string): boolean {
  const value = values[`hooks.${name}`]
  return value === true || (typeof value === 'string' && value !== 'built-in')
}

export function withServers(entry: DeckSetting, names: readonly string[], current: unknown): DeckSetting {
  if (entry.choicesFrom !== 'mcpServers') return entry
  return { ...entry, choices: [...new Set([...(entry.choices ?? []), ...[...names, current].filter(isMcpServerName)])] }
}

/** The turn-end toast's text. */
export function turnToastText(durationMs: number): string {
  return `Turn done · ${durationText(durationMs)}`
}

/** One MCP server to probe: its name and http(s) url. */
export type McpProbe = { name: string; url: string }

/**
 * The servers of a ~/.claude.json or .mcp.json text's `mcpServers` that have an http(s) `url` (http or
 * sse); a bad file has none. shortcut: a stdio server (a `command`) is not probed, as starting it
 * would run it; a check of it would need its own handshake.
 */
export function mcpProbes(text: string | undefined): McpProbe[] {
  const servers = text === undefined ? undefined : parseObject(text)?.mcpServers
  if (!isObject(servers)) return []
  return Object.entries(servers).flatMap(([name, entry]) =>
    isObject(entry) && typeof entry.url === 'string' && /^https?:\/\//i.test(entry.url) ? [{ name, url: entry.url }] : [],
  )
}

/** The names of the servers that are down: no answer (`status` absent: a network error or the timeout), or a 502, 503 or 504. */
export function mcpDown(results: readonly { name: string; status?: number }[]): string[] {
  return results.filter(one => one.status === undefined || DOWN_STATUSES.includes(one.status)).map(one => one.name)
}

/** One hook matcher fault: where it sits (file, event, entry index, matcher) and which rule fired. */
export type MatcherFault = { file: string; event: string; index: number; matcher: string; rule: string; message: string }

// The events and tools Claude Code knows (docs: hooks and debug-your-config, Claude Code 2.1.332);
// only the tool events run the tool-name rules. The rule names match the Python twin, the CI check
// check_hook_matchers.py: the same list in both.
const EVENTS: readonly string[] = [
  'SessionStart', 'Setup', 'UserPromptSubmit', 'UserPromptExpansion', 'PreToolUse', 'PreSkillShellCommand', 'PermissionRequest', 'PermissionDenied',
  'PostToolUse', 'PostToolUseFailure', 'PostToolBatch', 'Notification', 'MessageDisplay', 'SubagentStart', 'SubagentStop',
  'TaskCreated', 'TaskCompleted', 'Stop', 'StopFailure', 'TeammateIdle', 'InstructionsLoaded', 'ConfigChange', 'CwdChanged',
  'DirectoryAdded', 'FileChanged', 'WorktreeCreate', 'WorktreeRemove', 'PreCompact', 'PostCompact', 'PreModelSwitch',
  'PostModelSwitch', 'Elicitation', 'ElicitationResult', 'SessionEnd',
]
const TOOLS: readonly string[] = [
  'Agent', 'Artifact', 'AskUserQuestion', 'Bash', 'CronCreate', 'CronDelete', 'CronList', 'DesignSync', 'Edit',
  'EndConversation', 'EnterPlanMode', 'EnterWorktree', 'ExitPlanMode', 'ExitWorktree', 'Glob', 'Grep', 'LSP', 'ListAgents',
  'ListMcpResourcesTool', 'Monitor', 'NotebookEdit', 'PowerShell', 'PushNotification', 'Read', 'ReadMcpResourceDirTool',
  'ReadMcpResourceTool', 'RemoteTrigger', 'ReportFindings', 'ScheduleWakeup', 'SendFeedback', 'SendMessage', 'SendUserFile',
  'ShareOnboardingGuide', 'Skill', 'SubagentHandback', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskOutput', 'TaskStop',
  'TaskUpdate', 'TodoWrite', 'ToolSearch', 'WaitForMcpServers', 'WebFetch', 'WebSearch', 'Workflow', 'Write',
]
const TOOL_EVENTS: readonly string[] = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'PermissionDenied']

function fault(file: string, event: string, index: number, matcher: string, rule: string, message: string): MatcherFault {
  return { file, event, index, matcher, rule, message }
}

/** True for `mcp__<server>__<tool>` with a server and a tool, both non-empty. */
function isMcpTool(part: string): boolean {
  const rest = part.slice('mcp__'.length)
  // Split at the last __, as the Python twin's rpartition: the server keeps its underscores.
  const at = rest.lastIndexOf('__')
  return part.startsWith('mcp__') && at > 0 && rest.length > at + 2
}

/**
 * The hook matcher faults of a settings file's text (its `hooks` block), per the deck rule list; a
 * missing file (`undefined`) has no hooks, so no faults. shortcut: a regex matcher is not checked for
 * tool names, upgrade if a regex typo ever disables a hook.
 */
export function matcherFaults(text: string | undefined, file: string): MatcherFault[] {
  if (text === undefined) return []
  const settings = parseObject(text)
  if (settings === undefined) return [fault(file, 'hooks', 0, '', 'hooks-shape', 'the file is not valid JSON')]
  const block = settings.hooks
  if (block === undefined) return []
  if (!isObject(block)) return [fault(file, 'hooks', 0, '', 'hooks-shape', 'the hooks block is not an object')]
  const faults: MatcherFault[] = []
  for (const [event, entries] of Object.entries(block)) {
    if (!EVENTS.includes(event)) faults.push(fault(file, event, 0, '', 'event-unknown', `${event} is not an event`))
    if (!Array.isArray(entries)) {
      faults.push(fault(file, event, 0, '', 'hooks-shape', `${event} is not an array`))
      continue
    }
    entries.forEach((entry, index) => {
      if (!isObject(entry)) {
        faults.push(fault(file, event, index, '', 'hooks-shape', `${event}[${index}] is not an object`))
        return
      }
      const matcher = entry.matcher
      // "*", "" or no matcher matches all: nothing to check.
      if (matcher === undefined || matcher === '*' || matcher === '') return
      if (typeof matcher !== 'string') {
        faults.push(fault(file, event, index, JSON.stringify(matcher), 'matcher-array', 'the matcher is not a string'))
        return
      }
      if (matcher.includes(',')) faults.push(fault(file, event, index, matcher, 'matcher-comma', 'a comma list matches nothing; use |'))
      // A matcher of [A-Za-z0-9_- ,|] only is the exact path; any other character makes it a regex.
      if (!/^[A-Za-z0-9_\- ,|]+$/.test(matcher) || !TOOL_EVENTS.includes(event)) return
      const parts = [...new Set(matcher.split(/[|,]/).map(one => one.trim()).filter(one => one !== ''))]
      const lower = parts.filter(one => !TOOLS.includes(one) && TOOLS.some(tool => tool.toLowerCase() === one.toLowerCase()))
      if (lower.length > 0)
        faults.push(fault(file, event, index, matcher, 'matcher-lowercase', lower.map(one => `${one} is ${TOOLS.find(tool => tool.toLowerCase() === one.toLowerCase())}`).join('; ')))
      const unknown = parts.filter(one => !TOOLS.includes(one) && !lower.includes(one) && !isMcpTool(one))
      if (unknown.length > 0)
        faults.push(fault(file, event, index, matcher, 'matcher-unknown-tool', `${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not a tool and not mcp__<server>__<tool>`))
    })
  }
  return faults
}

/**
 * The matcher faults of the user's and this project's settings files and deck's own hooks.json at once;
 * a missing file reads as none, never an error. shortcut: other plugins' hooks.json files and
 * skill/agent frontmatter hooks are not read, upgrade when one ships a matcher.
 */
export async function matcherCheck($: EngineInterface, cwd: string): Promise<MatcherFault[]> {
  const dir = await claudeDir($)
  // A Set: in the home folder the project files are the user files, read once.
  const paths = [...new Set([`${dir}/settings.json`, `${dir}/settings.local.json`, `${cwd}/.claude/settings.json`, `${cwd}/.claude/settings.local.json`, `${$.plugin.root}/hooks/hooks.json`])]
  const readOrNone = (path: string): Promise<string | undefined> => $.fs.read(path).catch(() => undefined)
  return (await Promise.all(paths.map(async path => matcherFaults(await readOrNone(path), path)))).flat()
}

/** One server's HTTP status, or undefined for a network error or no answer within PROBE_MS. */
async function probe($: EngineInterface, one: McpProbe): Promise<{ name: string; status?: number }> {
  // Asking for JSON, not an event stream: an MCP server answers such a GET at once (often 405)
  // instead of holding a stream open, which would read as a timeout. No abort exists: a probe past
  // its time is left to end on its own.
  const answer = $.http.fetch(one.url, { headers: { accept: 'application/json' } }).then(
    response => response.status,
    () => undefined,
  )
  const status = await Promise.race([answer, $.clock.sleep(PROBE_MS).then(() => undefined)])
  return status === undefined ? { name: one.name } : { name: one.name, status }
}

/** Probes the http MCP servers of ~/.claude.json and `<cwd>/.mcp.json` at once; one toast names those down. */
async function mcpCheck($: EngineInterface, cwd: string): Promise<void> {
  const [claude, home] = await Promise.all([$.env.get('CLAUDE_CONFIG_DIR'), $.env.get('HOME')])
  const readOrNone = (path: string): Promise<string | undefined> => $.fs.read(path).catch(() => undefined)
  const [user, project] = await Promise.all([readOrNone(claudeJsonOf({ CLAUDE_CONFIG_DIR: claude, HOME: home }) ?? ''), readOrNone(`${cwd}/.mcp.json`)])
  // One probe per name: the project's entry wins over the user's, as Claude's own scopes do.
  const byName = new Map([...mcpProbes(user), ...mcpProbes(project)].map(one => [one.name, one]))
  const down = mcpDown(await Promise.all([...byName.values()].map(one => probe($, one))))
  if (down.length > 0) $.ui.toast(`MCP not answering: ${down.join(', ')}`, { timeoutMs: TOAST_MS })
}

/** Asks the guard script for this session's role in its checkout; toasts when it is the second session. */
async function checkoutToast($: EngineInterface, cwd: string): Promise<void> {
  const id = await $.session.id()
  const run = await runAtRoot($, ['python3', `${$.plugin.root}/hooks/shared-checkout.py`, 'status'], {
    stdin: JSON.stringify({ session_id: id, cwd }),
    timeoutMs: 15000,
  })
  const [role, holder] = run.stdout.trim().split('\n')
  if (role === 'secondary') $.ui.toast(holder ? `${SECOND_SESSION}. First: ${holder}` : SECOND_SESSION, { timeoutMs: TOAST_MS })
}

/** At session start, after the config's load, never awaited before the start goes on: the switched-On checks. */
export function startChecks($: EngineInterface, cwd: string): void {
  void read($, CONFIG)
    .then(({ values }) => {
      // A missing python3 or network makes a check do nothing.
      if (hookOn(values, 'mcpCheck')) void mcpCheck($, cwd).catch(() => undefined)
      if (hookOn(values, 'sharedCheckout')) void checkoutToast($, cwd).catch(() => undefined)
    })
    .catch(() => undefined)
}

/** At a main-loop turn's end: the turn toast when its switch is On. */
export async function turnToast($: EngineInterface, durationMs: number): Promise<void> {
  if (hookOn((await read($, CONFIG)).values, 'turnToast')) $.ui.toast(turnToastText(durationMs))
}

/** /toast <text>, always on; register.tsx's session.start registers the command. */
export function registerHooksTab(on: On): void {
  on('command.run', { command: 'toast' }, async ($, e) => {
    const text = e.args.trim()
    if (text === '') return { text: 'Usage: /toast <text>' }
    $.ui.toast(text, { timeoutMs: TOAST_MS })
    return { text: 'Toast shown.' }
  })
}
