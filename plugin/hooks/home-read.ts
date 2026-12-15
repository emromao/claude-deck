// The home tab's sources: each one a memory read or 1 small file read, nothing here starts a
// health or economy run. A failed read gives the field's empty value, so the tab always draws.
import type { EngineInterface } from 'claude-code'

import { claudeJsonOf } from './config'
import { readWrapperFile } from './forced'
import { healthDir } from './health-log'
import { mcpOffInProject, mcpServerNames } from './plugins'
import { newestReport } from './report-text'
import { REPORT_DIR } from './reports'
import { runAtRoot } from './run'
import { parseObject } from './settings-file'

/** What the home tab draws from: each field is one row function's input. */
export type HomeSources = {
  mcpRecord: unknown
  mcpConfigured: string[]
  mcpDisabled: string[]
  report: unknown
  lastErrorLine: string | undefined
  wrapperActive: boolean
  update: unknown
  version: string
}

// The ~/.claude.json read keyed by its mtime: the file can be large and the tab redraws often,
// so the names are read again only when it changed.
const keptMcp: Partial<Record<'user' | 'project', { path: string; mtimeMs: number; names: string[]; json: unknown }>> = {}

/** The text at `path` as a JSON object; undefined when the file is missing, unreadable or no object. */
async function readJson($: EngineInterface, path: string): Promise<unknown> {
  const text = await $.fs.read(path).catch(() => undefined)
  return text === undefined ? undefined : parseObject(text)
}

/** The ~/.claude.json read again only when its mtime changed: the configured server names and the
 *  parse the project's disabled list is filtered from; empty when there is no file. */
export async function mcpOfClaudeJson($: EngineInterface, path: string | undefined, scope: 'user' | 'project'): Promise<{ names: string[]; json: unknown }> {
  if (path === undefined) return { names: [], json: undefined }
  const mtimeMs = (await $.fs.stat(path).catch(() => undefined))?.mtimeMs
  const kept = keptMcp[scope]
  if (mtimeMs !== undefined && kept?.path === path && kept.mtimeMs === mtimeMs) return kept
  const text = await $.fs.read(path).catch(() => undefined)
  const found = { names: mcpServerNames(text), json: parseObject(text) as unknown }
  // A failed read is not kept: the next draw reads again.
  if (mtimeMs !== undefined && text !== undefined) keptMcp[scope] = { path, mtimeMs, ...found }
  return found
}

/** The .json beside the newest economy report .md, picked by newestReport as the reports tab
 *  picks it (writeReport writes the .json first); undefined when there is none. */
async function newestEconomyReport($: EngineInterface, home: string): Promise<unknown> {
  const dir = `${home}/${REPORT_DIR}`
  const names = await $.fs.list(dir).then(all => all.filter(one => one.kind === 'file').map(one => one.name), () => [])
  const newest = newestReport(names, 'economy')
  return newest === undefined ? undefined : readJson($, `${dir}/${newest.replace(/\.md$/, '.json')}`)
}

/** The errors.jsonl last line, tailed as readLogFacts tails it; undefined when there is none. */
async function lastErrorLine($: EngineInterface, health: string): Promise<string | undefined> {
  const ran = await runAtRoot($, ['tail', '-n', '1', `${health}/errors.jsonl`]).catch(() => undefined)
  return ran?.exitCode === 0 ? ran.stdout.split('\n').filter(one => one !== '').pop() : undefined
}

/** Every source the home tab draws, read cheap; never rejects. */
export async function readHomeSources($: EngineInterface, cwd: string): Promise<HomeSources> {
  // The loader takes each env name from a literal at the call site, so no helper takes the name.
  const none = (): undefined => undefined
  const [claude, home] = await Promise.all([$.env.get('CLAUDE_CONFIG_DIR').catch(none), $.env.get('HOME').catch(none)])
  const [health, cache] = await Promise.all([
    healthDir($).catch(() => undefined),
    Promise.resolve((await $.env.get('XDG_CACHE_HOME').catch(none)) || (home !== undefined ? `${home}/.cache` : undefined)),
  ])
  const userJson = claudeJsonOf({ CLAUDE_CONFIG_DIR: claude, HOME: home })
  const [mcp, projectServers, mcpRecord, report, errorLine, wrapper, update, manifest] = await Promise.all([
    mcpOfClaudeJson($, userJson, 'user'),
    // No cwd ('') reads no project servers, never /.mcp.json at the filesystem root.
    mcpOfClaudeJson($, cwd === '' ? undefined : `${cwd}/.mcp.json`, 'project'),
    health === undefined ? Promise.resolve(undefined) : readJson($, `${health}/mcp-calls.json`),
    home === undefined ? Promise.resolve(undefined) : newestEconomyReport($, home),
    health === undefined ? Promise.resolve(undefined) : lastErrorLine($, health),
    readWrapperFile($).catch(() => undefined),
    cache === undefined ? Promise.resolve(undefined) : readJson($, `${cache}/claude-deck/updates.json`),
    $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`).catch(() => undefined),
  ])
  const version = parseObject(manifest)?.version
  return {
    mcpRecord,
    mcpConfigured: [...new Set([...mcp.names, ...projectServers.names])],
    mcpDisabled: [...mcpOffInProject(mcp.json, cwd)],
    report,
    lastErrorLine: errorLine,
    wrapperActive: wrapper !== undefined,
    update,
    version: typeof version === 'string' ? version : '',
  }
}
