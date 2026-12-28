// The report exports of the tools tab: per press two files with one stem in $HOME/claude-deck-reports,
// mode 0600, both scrubbed (scrub.ts): <stem>.json the data, <stem>.md the summary and that data as a
// human reads it (report-text.ts); the newest .md per kind is the row's last run. The health report runs
// every check now and adds the versions, config, settings and log facts a reader on another machine
// needs; the economy report runs the shipped economy-report.py over 7 days of transcripts and economy
// logs; the press state per kind draws the buttons.
import { atom, read } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import { cacheHome, claudeDir, DEFAULT_CONFIG, isObject } from './config'
import { forcedNote, inertNote, MANAGED_DIRS, readLayers } from './forced'
import { firstLine } from './grid'
import { healthDir } from './health-log'
import { lastHealth, runChecks } from './health-run'
import { KEY_SETS, keysOn } from './keybindings'
import { DECK_LIST } from './list'
import { newestReport, renderReport, reportShort } from './report-text'
import { runAtRoot, writeWhole } from './run'
import { scrub, scrubText } from './scrub'
import { parseObject } from './settings-file'
import { stateEntries, type StateEntry, type StateListing } from './state-registry'
import { runTime } from './tools-tab'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

export const REPORT_DIR = 'claude-deck-reports'
export const HEALTH_REPORT_MS = 30_000
export const ECONOMY_REPORT_MS = 600_000

export type ReportKind = 'health' | 'economy'
/** `since`: the running press's start, epoch ms. */
export type ReportState = { running: boolean; since?: number; path?: string; error?: string }

const RUN_MS = 5000
// A slow disk: the report then shows no folder sizes, inside HEALTH_REPORT_MS.
const DU_MS = 15_000
const LOG_LINES = 200
const TOOLS: readonly string[] = ['bash', 'python3', 'grep']
// A new file made empty with mode 0600: noclobber fails on an existing path (a symlink to a file
// too), and the tests fail on one that is no plain file, so none is truncated or followed.
export const NEW_0600 = 'umask 077 && set -C && : > "$1" && [ -f "$1" ] && [ ! -h "$1" ]'
const NEW_TRIES = 10

// Each kind's last press, in this process.
const states: Record<ReportKind, ReportState> = { health: { running: false }, economy: { running: false } }

const two = (n: number): string => String(n).padStart(2, '0')

/** `<kind>-<host>-YYYYMMDD-HHMMSS-<n>.md` in local time, `n` the try (makeNew); a host char outside [A-Za-z0-9._-] becomes `_`. */
export function reportName(kind: ReportKind, host: string, now: Date, n: number): string {
  const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`
  return `${kind}-${host.replace(/[^A-Za-z0-9._-]/g, '_')}-${stamp}-${n}.md`
}

/** `uname -n`; `host` when it does not answer. */
async function hostName($: EngineInterface): Promise<string> {
  const ran = await runAtRoot($, ['uname', '-n'], { timeoutMs: RUN_MS }).catch(() => undefined)
  return (ran?.exitCode === 0 ? ran.stdout.trim() : '') || 'host'
}

/** Writes `text` to `path` whole, as a new 0600 file: the old one (or a symlink there: rm never
 *  follows one) removed, then NEW_0600, so writeWhole keeps that 0600 mode. */
export async function writePrivate($: EngineInterface, path: string, text: string): Promise<void> {
  const removed = await runAtRoot($, ['rm', '-f', '--', path])
  if (removed.exitCode !== 0) throw new Error(removed.stderr.trim() || `could not remove ${path}`)
  const made = await runAtRoot($, ['sh', '-c', NEW_0600, 'sh', path])
  if (made.exitCode !== 0) throw new Error(made.stderr.trim() || `could not make ${path}`)
  await writeWhole($, path, text)
}

/** Makes each of `paths(n)` a new empty 0600 file (NEW_0600) for the first n of 1..NEW_TRIES where
 *  all of them are new; those paths. A try that fails part-way leaves the files it made, empty. `run`
 *  (argv only) replaces `runAtRoot` in tests. */
export async function makeNew($: EngineInterface, paths: (n: number) => string[], run?: (argv: string[]) => ReturnType<typeof runAtRoot>): Promise<string[]> {
  const runIn = run ?? ((argv: string[]) => runAtRoot($, argv))
  let why = ''
  for (let n = 1; n <= NEW_TRIES; n++) {
    const all = paths(n)
    let made = true
    for (const path of all) {
      const ran = await runIn(['sh', '-c', NEW_0600, 'sh', path])
      if (ran.exitCode === 0) continue
      why = ran.stderr.trim() || `could not make ${path}`
      made = false
      break
    }
    if (made) return all
  }
  throw new Error(why)
}

/** Writes the scrubbed data to $HOME/claude-deck-reports/<stem>.json, then its human markdown
 *  (renderReport, scrubbed) to <stem>.md, both new files of mode 0600 (makeNew); the .md's path. */
export async function writeReport($: EngineInterface, kind: ReportKind, title: string, summary: string[], data: unknown): Promise<string> {
  const home = await $.env.get('HOME')
  if (!home) throw new Error('HOME is not set')
  const dir = `${home}/${REPORT_DIR}`
  const made = await runAtRoot($, ['mkdir', '-p', dir])
  if (made.exitCode !== 0) throw new Error(made.stderr.trim() || `mkdir: exit code ${made.exitCode}`)
  const [host, now] = await Promise.all([hostName($), $.clock.now()])
  // The .json first: a found .md always has its sibling.
  const [json, path] = await makeNew($, n => {
    const md = `${dir}/${reportName(kind, host, new Date(now), n)}`
    return [md.replace(/\.md$/, '.json'), md]
  })
  try {
    const clean = scrub(data)
    await writeWhole($, json!, `${JSON.stringify(clean, null, 2)}\n`)
    await writeWhole($, path!, scrubText(renderReport(title, summary.map(scrubText), clean)))
    return path!
  } catch (err) {
    await runAtRoot($, ['rm', '-f', '--', json!, path!], { timeoutMs: RUN_MS }).catch(() => undefined)
    throw err
  }
}

/** A kind's newest report, by the time in its file name (any host): its .md path, `YYYY-MM-DD HH:MM` and short result. */
export type LastReport = { path: string; time: string; short: string }

/** The newest $HOME/claude-deck-reports/<kind>-*-YYYYMMDD-HHMM[SS-<n>].md; null when none (or no HOME). */
export async function lastReport($: EngineInterface, kind: ReportKind): Promise<LastReport | null> {
  const home = await $.env.get('HOME')
  if (!home) return null
  const dir = `${home}/${REPORT_DIR}`
  const entries = await $.fs.list(dir).catch(() => [])
  const name = newestReport(entries.filter(one => one.kind === 'file').map(one => one.name), kind)
  if (name === undefined) return null
  const path = `${dir}/${name}`
  const text = await $.fs.read(path).catch(() => undefined)
  const stamp = /(\d{8}-\d{4})(?:\d{2}-\d+)?\.md$/.exec(name)?.[1] ?? ''
  return { path, time: runTime(stamp), short: text === undefined ? 'not read' : reportShort(kind, text) }
}

/** `work`, or a rejection once `ms` passed on $.clock (the work runs on; its result is then dropped). */
function within<T>($: EngineInterface, ms: number, what: string, work: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = $.clock.after(ms, () => reject(new Error(`${what} took over ${ms / 1000} s`)))
    work().finally(() => timer.cancel()).then(resolve, reject)
  })
}

/** A command's first output line, trimmed; `missing` when it cannot start (or passes the cap). */
async function versionLine($: EngineInterface, argv: string[]): Promise<string> {
  const ran = await runAtRoot($, argv, { timeoutMs: RUN_MS }).catch(() => undefined)
  return ran === undefined ? 'missing' : firstLine(ran.stdout || ran.stderr)
}

/** deck's (the root manifest), Claude Code's, the OS's and each tool's version. */
async function versionsOf($: EngineInterface): Promise<Record<string, string>> {
  const [manifest, claude, os, ...tools] = await Promise.all([
    $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`).catch(() => undefined),
    $.session.version().then(one => one.version, () => 'missing'),
    versionLine($, ['uname', '-sr']),
    ...TOOLS.map(tool => versionLine($, [tool, '--version'])),
  ])
  const deck = parseObject(manifest)?.version
  return { deck: typeof deck === 'string' ? deck : 'missing', claude, os, ...Object.fromEntries(TOOLS.map((tool, n) => [tool, tools[n]!])) }
}

/** The JSON objects among a log's last LOG_LINES lines; a torn line is skipped, a missing log is none. */
async function logLines($: EngineInterface, file: string): Promise<Record<string, unknown>[]> {
  const ran = await runAtRoot($, ['tail', '-n', String(LOG_LINES), file], { timeoutMs: RUN_MS }).catch(() => undefined)
  return (ran?.exitCode === 0 ? ran.stdout : '').split('\n').flatMap(line => {
    try {
      const value: unknown = JSON.parse(line)
      return isObject(value) ? [value] : []
    } catch {
      return []
    }
  })
}

/** Each entry of `folder`: a file its size, a folder `{ size, files }` of its direct files; none when it does not list. */
async function sizesOf($: EngineInterface, folder: string): Promise<Record<string, unknown>> {
  const entries = await $.fs.list(folder).catch(() => [])
  return Object.fromEntries(await Promise.all(entries.map(async one => {
    if (one.kind !== 'dir') return [one.name, one.size]
    const files = (await $.fs.list(`${folder}/${one.name}`).catch(() => [])).filter(inner => inner.kind === 'file')
    return [one.name, { size: files.reduce((sum, inner) => sum + inner.size, 0), files: files.length }]
  })))
}

/** Every folder directly under deck's config and cache folders, and each base's own files, beside the registry's rows (stateEntries). */
async function stateOf($: EngineInterface, config: string): Promise<StateEntry[]> {
  const [cache, now] = await Promise.all([cacheHome($), $.clock.now()])
  const roots: [StateListing['base'], string][] = [...(cache === undefined ? [] : [['cache', `${cache}/claude-deck`] as [StateListing['base'], string]]), ['config', `${config}/claude-deck`]]
  const found = (await Promise.all(roots.map(async ([base, root]) => {
    const all = await $.fs.list(root).catch(() => null)
    const own = all?.filter(one => one.kind !== 'dir') ?? null
    const inner = await Promise.all((all ?? []).filter(one => one.kind === 'dir').map(async ({ name }) =>
      ({ base, folder: name, path: `${root}/${name}`, entries: await $.fs.list(`${root}/${name}`).catch(() => null), size: null })))
    return [{ base, folder: '', path: '', entries: own, size: own?.reduce((sum, one) => sum + one.size, 0) ?? null }, ...inner]
  }))).flat()
  const paths = found.flatMap(one => (one.path === '' ? [] : [one.path]))
  // du exits 1 for a subfolder it cannot read, yet prints the rest: its lines count, not its exit code.
  const ran = paths.length === 0 ? undefined : await runAtRoot($, ['du', '-sk', '--', ...paths], { timeoutMs: DU_MS }).catch(() => undefined)
  const sizes = new Map((ran?.stdout ?? '').split('\n').map(line => [line.slice(line.indexOf('\t') + 1), parseInt(line, 10) * 1024]))
  return stateEntries(found.map(({ path, ...one }) => ({ ...one, size: one.size ?? sizes.get(path) ?? null })), now)
}

/** The first managed settings dir that holds a managed-settings.json or .d, as readManaged picks it; null for none. */
async function managedDir($: EngineInterface): Promise<string | null> {
  for (const dir of MANAGED_DIRS) {
    const found = await Promise.all([`${dir}/managed-settings.json`, `${dir}/managed-settings.d`].map(path => $.fs.exists(path).catch(() => false)))
    if (found.includes(true)) return dir
  }
  return null
}

/** The deck-owned pairs keybindings.json holds, per key set. */
function bindingsOf(text: string | undefined): Record<string, Record<string, string>> {
  return Object.fromEntries(Object.entries(KEY_SETS).map(([set, { keys, context }]) => [
    set,
    Object.fromEntries(Object.entries(keys).filter(([key, action]) => keysOn(text, { [key]: action }, context))),
  ]))
}

/** The health report: every check run now (never the shared file), the facts around them, written; its path. Gathering over
 *  HEALTH_REPORT_MS rejects before any write; the write runs outside that bound, so a written report never reports a failure. */
export async function healthReport($: EngineInterface): Promise<string> {
  const { summary, data } = await within($, HEALTH_REPORT_MS, 'the health report', async () => {
    const [dir, home, health] = await Promise.all([claudeDir($), $.env.get('HOME'), healthDir($)])
    const folders = [...(home ? [`${home}/.cache/claude-deck`] : []), `${dir}/claude-deck`]
    const [result, host, versions, config, layers, keybindings, errors, hookExits, unreadCommands, sizes, state, configDir, managed, proc] = await Promise.all([
      runChecks($, lastHealth()),
      hostName($),
      versionsOf($),
      read($, CONFIG).then(one => one.values),
      readLayers($),
      $.fs.read(`${dir}/keybindings.json`).catch(() => undefined),
      logLines($, `${health}/errors.jsonl`),
      logLines($, `${health}/hook-exits.jsonl`),
      logLines($, `${health}/unread-commands.jsonl`),
      Promise.all(folders.map(async folder => [folder, await sizesOf($, folder)])).then(Object.fromEntries),
      stateOf($, dir),
      $.env.get('CLAUDE_CONFIG_DIR'),
      managedDir($),
      $.fs.exists('/proc/meminfo').catch(() => false),
    ])
    // The claude rows as the forced.rows check sees them: notes only, never the raw layers.
    const forced = DECK_LIST.filter(one => one.section === 'claude').flatMap(one =>
      [forcedNote(one, layers), inertNote(one, layers)].flatMap(note => (note === undefined ? [] : [{ label: one.label, note }])),
    )
    const problems = result.checks.filter(one => one.status === 'problem').map(one => one.id)
    const summary = [
      `deck ${versions.deck}, Claude Code ${versions.claude}, host ${host}`,
      problems.length === 0 ? 'no problem' : `${problems.length} problem${problems.length === 1 ? '' : 's'}: ${problems.join(', ')}`,
      `written ${new Date(await $.clock.now()).toISOString()}`,
    ]
    const data = {
      checks: result.checks,
      versions,
      config,
      settings: { statusLine: layers.user?.statusLine ?? null, bindings: bindingsOf(keybindings), forced },
      errors,
      hookExits,
      unreadCommands,
      sizes,
      state,
      platform: { CLAUDE_CONFIG_DIR: configDir ?? null, managedDir: managed, proc },
    }
    return { summary, data }
  })
  return writeReport($, 'health', 'deck health report', summary, data)
}

/** The economy report: economy-report.py over <dir>/projects and the economy logs (7 days), the start-context charts for
 *  this session's cwd, its summary and data written; its path. */
export async function economyReport($: EngineInterface): Promise<string> {
  // No session cwd: the report still runs, and its workspace chart uses the process cwd.
  const [dir, cwd] = await Promise.all([claudeDir($), $.session.cwd().catch(() => undefined)])
  const argv = ['python3', `${$.plugin.root}/economy/economy-report.py`, '--projects', `${dir}/projects`, '--logs', `${dir}/claude-deck/economy`,
    ...(cwd === undefined ? [] : ['--cwd', cwd])]
  // A run past ECONOMY_REPORT_MS also rejects: only a start failure (ENOENT) means no python3.
  const ran = await runAtRoot($, argv, { timeoutMs: ECONOMY_REPORT_MS }).catch((err: unknown) => {
    throw String(err).includes('ENOENT') ? new Error('python3 not found') : err
  })
  if (ran.exitCode !== 0) throw new Error(ran.stderr.trim() || `economy-report.py: exit code ${ran.exitCode}`)
  if (ran.isStdoutTruncated) throw new Error('the economy data is over 4 MiB')
  const { summary, data } = JSON.parse(ran.stdout) as { summary: string[]; data: unknown }
  return writeReport($, 'economy', 'deck economy report (7 days)', summary, data)
}

/** The kind's last press: running, else the path written or the error. */
export function reportState(kind: ReportKind): ReportState {
  return states[kind]
}

/**
 * A press: nothing while that kind runs; else running and a redraw, then the path or the error with its
 * toast, and a redraw; resolves to the written path, undefined on a failure or a press while running. `make` takes no $: the hooks loader refuses a $ passed to a parameter.
 */
export async function runReport($: EngineInterface, kind: ReportKind, make: () => Promise<string>, redraw: () => void): Promise<string | undefined> {
  if (states[kind].running) return undefined
  states[kind] = { running: true, since: Date.now() }
  redraw()
  let path: string | undefined
  try {
    path = await make()
    states[kind] = { running: false, path }
    $.ui.toast(`deck: ${kind} report written: ${path}`)
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    states[kind] = { running: false, error }
    $.ui.toast(`deck: the ${kind} report failed: ${error}`)
  }
  redraw()
  return path
}
