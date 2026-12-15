// What each running session applied of the settings deck's claude rows write, and the restart mark.
// Claude Code hot-reloads settings.json: an added or changed `env` name reaches every running
// session's process env, a removed one stays until that session restarts, and a few keys are read
// only at start (START_ONLY_SETTINGS, START_ONLY_ENV). Each process writes what it holds to
// ~/.cache/claude-deck/applied/<pid>.json (by pid: a /clear or a resume goes on under a new session
// id), and the panel marks a row whose value some live session holds against the settings' will.
// Pure checks first, then the reads and writes through $, then the one 2 s watch that also reloads
// deck's config file (configTick) and adopts outside changes of the Claude rows (adoptTick).
import type { EngineInterface, Timer } from 'claude-code'

import { cacheEnvName } from './claude'
import { configTick, isObject } from './config'
import { logError } from './health-log'
import { DECK_LIST } from './list'
import { paneBgTick } from './pane-bg'
import { bump } from './redraw'
import { settingsPath } from './settings-file'
import { adoptTick } from './stored'
import { writeLayout } from './statusline'
import type { DeckSetting } from '../types'
import { runAtRoot, writeWhole } from './run'
import { gatedOff } from './version-gate'

// The settings keys and env names Claude Code 2.1.316 reads only at start (an older one turns the
// restart mark off, version-gate.ts); every other one deck
// manages is read per use (a merged-settings getter, or process.env at use time; the settings
// watcher re-merges and copies kept env keys into process.env), so it never needs a restart except
// an env name the file removed. Seen in the binary:
// - `tui`: the renderer is chosen at mount; "Run /tui fullscreen to switch (this restarts and resumes
//   your session)", "Couldn't switch renderers … The setting was saved; restart Claude Code to apply it."
// - `permissions.defaultMode`: seeds the session's starting mode only (mhi({seed,settingsMode,sentMode,
//   startsIn})); a running session keeps its mode.
// - CLAUDE_CODE_FORCE_TERMINAL_IMAGES: memoized, `get imageFiles(){return this.#t??=new s(i.
//   CLAUDE_CODE_FORCE_TERMINAL_IMAGES?…)}`, never invalidated.
// - CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: memoized, read only inside `defaultFileReadingLimits??=
//   {maxSizeBytes:…,maxTokens:o()??…}`.
// - CLAUDE_CODE_TOOL_MEMORY_LIMIT: the docs (tools-reference#memory-limit-on-linux-and-wsl), "a
//   changed value applies only after relaunching claude".
// - CLAUDE_CODE_MODEL_CAPABILITIES: the capabilities are read once at start (its own type file, the
//   per_turn_effort remark: "first-party API only, and until the API refuses it").
export const START_ONLY_SETTINGS: readonly string[] = ['tui', 'permissions.defaultMode']
export const START_ONLY_ENV: readonly string[] = ['CLAUDE_CODE_FORCE_TERMINAL_IMAGES', 'CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS', 'CLAUDE_CODE_TOOL_MEMORY_LIMIT', 'CLAUDE_CODE_MODEL_CAPABILITIES']

/** One process's applied file: its pid, its start time (`ticks`, stat field 22; none in an older deck's file), the settings file it reads, each managed env name it holds (null: unset), the managed names its start env (the shell) sets, each start-only key's value at its start. */
export type DeckApplied = { pid: number; ticks?: number; settings: string; env: Record<string, string | null>; shell: Record<string, string>; start: Record<string, unknown> }
/** What the settings ask for now, in the applied file's shapes. */
export type DeckWanted = { env: Record<string, string | null>; start: Record<string, unknown> }
/** A row some sessions must restart for: how many, and whether this session is one. */
export type DeckPending = { n: number; self: boolean }

const TICK_MS = 2000
const DAY_MS = 86_400_000
// An applied file older than this is gone: a session that died without its session.end.
const OLD_MS = 2 * DAY_MS


/** The env names one row writes: an env row's name, an envFlags row's names, a cache TTL row's Off name and TTL var; none for a held row (it writes no settings file). */
export function rowEnvNames(entry: DeckSetting): string[] {
  if (entry.hold !== undefined) return []
  if (entry.applies === 'env') return entry.target ? [entry.target] : []
  if (entry.applies === 'envFlags') return [...(entry.targets ?? [])]
  if (entry.applies === 'cacheTtl') return [...(entry.off === undefined ? [] : [entry.off]), cacheEnvName(entry.target ?? '')]
  return []
}

/** The start-only settings key one row writes (its target), or none. */
export function rowStartKeys(entry: DeckSetting): string[] {
  return (entry.applies === 'settings' || entry.applies === 'permissionMode') && START_ONLY_SETTINGS.includes(entry.target ?? '') ? [entry.target!] : []
}

/** The env names deck's rows write; unique, list order. */
export function managedEnvNames(list: readonly DeckSetting[]): string[] {
  return [...new Set(list.flatMap(rowEnvNames).filter(name => name !== ''))]
}

/** A process environ's text (NUL-separated NAME=value) as a record, split on the first `=`; a segment with no name is skipped. */
export function parseEnviron(text: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const one of text.split('\0')) {
    const at = one.indexOf('=')
    if (at > 0) env[one.slice(0, at)] = one.slice(at + 1)
  }
  return env
}

/**
 * The applied file's `env`: per name the live value (a START_ONLY_ENV name's as `captured` at start),
 * null when unset. A name the shell set is recorded too; `shell` holds what a restart would give it,
 * and pendingRows compares against that when the settings have none.
 */
export function appliedEnv(names: readonly string[], live: Record<string, string | undefined>, captured: Record<string, string | undefined>): Record<string, string | null> {
  const env: Record<string, string | null> = {}
  for (const name of names) {
    const value = START_ONLY_ENV.includes(name) ? captured[name] : live[name]
    env[name] = value ?? null
  }
  return env
}

/** The managed names the process's start env (the shell and Claude's launcher) sets, with their values. */
export function shellEnv(names: readonly string[], environ: Record<string, string>): Record<string, string> {
  const shell: Record<string, string> = {}
  for (const name of names) {
    const value = environ[name]
    if (value !== undefined) shell[name] = value
  }
  return shell
}

/** The settings' will: each name of the merged `env` as a string, null when absent; each start-only value, null when absent. */
export function wantedOf(names: readonly string[], env: unknown, start: Record<string, unknown>): DeckWanted {
  const set = isObject(env) ? env : {}
  return {
    env: Object.fromEntries(names.map(name => [name, set[name] === undefined || set[name] === null ? null : String(set[name])])),
    start: Object.fromEntries(Object.entries(start).map(([key, value]) => [key, value ?? null])),
  }
}

/**
 * The rows some session must restart for: a session counts for a row when one of the row's names or
 * keys is in its file and differs from `wanted` (env as strings or null, a name the settings have
 * none of against the shell's value, start values as JSON).
 */
export function pendingRows(entries: readonly DeckSetting[], wanted: DeckWanted, sessions: readonly DeckApplied[], selfPid: number): Map<string, DeckPending> {
  const pending = new Map<string, DeckPending>()
  for (const entry of entries) {
    const names = rowEnvNames(entry)
    const keys = rowStartKeys(entry)
    if (names.length === 0 && keys.length === 0) continue
    let n = 0
    let self = false
    for (const one of sessions) {
      const differs =
        names.some(name => name in one.env && one.env[name] !== (wanted.env[name] ?? one.shell[name] ?? null)) ||
        keys.some(key => key in one.start && JSON.stringify(one.start[key]) !== JSON.stringify(wanted.start[key] ?? null))
      if (!differs) continue
      n += 1
      if (one.pid === selfPid) self = true
    }
    if (n > 0) pending.set(entry.key, { n, self })
  }
  return pending
}

/** A pending row's hint: this session alone, else the count. */
export function pendingHint(pending: DeckPending): string {
  if (pending.n === 1) return pending.self ? 'restart this session' : 'restart: 1 session'
  return `restart: ${pending.n} sessions`
}

/** An applied file's text as a session; none when it is not one (outside data: every field checked; a missing `shell` reads as none). */
export function parseApplied(text: string | undefined): DeckApplied | undefined {
  if (text === undefined) return undefined
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isObject(raw) || !Number.isInteger(raw.pid) || (raw.pid as number) <= 0 || typeof raw.settings !== 'string') return undefined
  if (!isObject(raw.env) || !Object.values(raw.env).every(one => one === null || typeof one === 'string') || !isObject(raw.start)) return undefined
  const shell = raw.shell ?? {}
  if (!isObject(shell) || !Object.values(shell).every(one => typeof one === 'string')) return undefined
  if (raw.ticks !== undefined && !Number.isInteger(raw.ticks)) return undefined
  const ticks = raw.ticks === undefined ? {} : { ticks: raw.ticks as number }
  return { pid: raw.pid as number, ...ticks, settings: raw.settings, env: raw.env as Record<string, string | null>, shell: shell as Record<string, string>, start: raw.start }
}

/** A /proc/<pid>/stat text's pid and start time (field 22, clock ticks since the boot); NaN where it holds none. */
export function statOf(text: string): { pid: number; ticks: number } {
  // The command name sits in parentheses and may hold ')' itself: the fields resume after the last one.
  const close = text.lastIndexOf(')')
  const stat = close < 0 ? [text] : [text.slice(0, close), text.slice(close + 1)]
  // Field 3 is index 0 past the command name.
  return { pid: Number((stat[0] ?? '').split(' ')[0]), ticks: Number((stat[1] ?? '').trim().split(/\s+/)[19]) }
}

/** The live process env's say in the managed names, one spelled $.env.get per name: the runtime reads a literal name only, so a new env row's name goes here too. */
export async function liveEnv($: EngineInterface): Promise<Record<string, string | undefined>> {
  return {
    CLAUDE_CODE_SCROLL_SPEED: await $.env.get('CLAUDE_CODE_SCROLL_SPEED'),
    MCP_TIMEOUT: await $.env.get('MCP_TIMEOUT'),
    MCP_TOOL_TIMEOUT: await $.env.get('MCP_TOOL_TIMEOUT'),
    MAX_MCP_OUTPUT_TOKENS: await $.env.get('MAX_MCP_OUTPUT_TOKENS'),
    CLAUDE_CODE_FORCE_TERMINAL_IMAGES: await $.env.get('CLAUDE_CODE_FORCE_TERMINAL_IMAGES'),
    CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: await $.env.get('CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS'),
    DISABLE_TELEMETRY: await $.env.get('DISABLE_TELEMETRY'),
    DISABLE_ERROR_REPORTING: await $.env.get('DISABLE_ERROR_REPORTING'),
    DISABLE_BUG_COMMAND: await $.env.get('DISABLE_BUG_COMMAND'),
    DISABLE_AUTOUPDATER: await $.env.get('DISABLE_AUTOUPDATER'),
    CLAUDE_CODE_DISABLE_FEATURE_FLAGS: await $.env.get('CLAUDE_CODE_DISABLE_FEATURE_FLAGS'),
    CLAUDE_CODE_DISABLE_ULTRATHINK: await $.env.get('CLAUDE_CODE_DISABLE_ULTRATHINK'),
    CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES: await $.env.get('CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES'),
    DISABLE_PROMPT_CACHING: await $.env.get('DISABLE_PROMPT_CACHING'),
    CLAUDE_CODE_PROMPT_CACHE_TTL: await $.env.get('CLAUDE_CODE_PROMPT_CACHE_TTL'),
    CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: await $.env.get('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL'),
    CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: await $.env.get('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS'),
    CLAUDE_CODE_LOOP_KEEPALIVE: await $.env.get('CLAUDE_CODE_LOOP_KEEPALIVE'),
    CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: await $.env.get('CLAUDE_CODE_EXPERIMENTAL_CODE_MODE'),
    CLAUDE_CODE_TOOL_MEMORY_LIMIT: await $.env.get('CLAUDE_CODE_TOOL_MEMORY_LIMIT'),
    CLAUDE_CODE_TOOL_MEMORY_CGROUP_EXCLUDE: await $.env.get('CLAUDE_CODE_TOOL_MEMORY_CGROUP_EXCLUDE'),
    BASH_DEFAULT_TIMEOUT_MS: await $.env.get('BASH_DEFAULT_TIMEOUT_MS'),
    CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: await $.env.get('CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS'),
    CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS: await $.env.get('CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS'),
    CLAUDE_CODE_MODEL_CAPABILITIES: await $.env.get('CLAUDE_CODE_MODEL_CAPABILITIES'),
  }
}

/** Each start-only key's value in the merged settings, a nested path picked key by key; null when unset (a JSON value). */
function startValues(merged: unknown): Record<string, unknown> {
  return Object.fromEntries(START_ONLY_SETTINGS.map(path => [path, path.split('.').reduce<unknown>((value, key) => (isObject(value) ? value[key] : undefined), merged) ?? null]))
}

/** What this session's merged settings ask for now: one in-process read, no file. */
async function readWanted($: EngineInterface): Promise<DeckWanted> {
  const merged: unknown = await $.settings.read()
  return wantedOf(managedEnvNames(DECK_LIST), isObject(merged) ? merged.env : undefined, startValues(merged))
}

type DirEntry = { name: string; kind: string; mtimeMs: number }

/** The applied dir's `<pid>.json` files; the ones older than 2 days are removed first (a failed rm is left for the next look). */
async function listApplied($: EngineInterface, dir: string): Promise<DirEntry[]> {
  const files = (await $.fs.list(dir).catch(() => [])).filter(one => one.kind === 'file' && /^\d+\.json$/.test(one.name))
  const now = Date.now()
  const old = files.filter(one => now - one.mtimeMs > OLD_MS)
  if (old.length > 0) await runAtRoot($, ['rm', '-f', '--', ...old.map(one => `${dir}/${one.name}`)]).catch(() => undefined)
  return files.filter(one => !old.includes(one))
}

/** The applied files of live sessions on this settings file; a dead pid, a pid reused since (another start time), another settings path (another CLAUDE_CONFIG_DIR) or a bad file is skipped. */
export async function readSessions($: EngineInterface, dir: string, settings: string): Promise<DeckApplied[]> {
  const files = await Promise.all(
    (await listApplied($, dir)).map(async one => {
      const file = parseApplied(await $.fs.read(`${dir}/${one.name}`).catch(() => undefined))
      if (file === undefined || file.settings !== settings) return undefined
      if (!(await $.fs.exists(`/proc/${file.pid}`).catch(() => false))) return undefined
      if (file.ticks === undefined) return file
      return statOf(await $.fs.read(`/proc/${file.pid}/stat`).catch(() => '')).ticks === file.ticks ? file : undefined
    }),
  )
  return files.filter((one): one is DeckApplied => one !== undefined)
}

// This process as its first session.start found it; undefined before it, or with no /proc.
let self: { pid: number; ticks: number | undefined; dir: string; settings: string; captured: Record<string, string | undefined>; shell: Record<string, string>; start: Record<string, unknown> } | undefined
// Set by an end, cleared by the next start: a start capture under way stays quiet after it.
let ended = false
// The text last written to this process's file; '' writes on the next tick.
let written = ''
// The other files' names and mtimes at the last tick, so their change redraws the pane.
let dirSign = ''
// How many rows wait for a restart of this session (the deck menu label's mark).
let ownPending = 0
let watch: Timer | undefined
// The tick under way, if any: the next one skips, and an end waits for it.
let ticking: Promise<unknown> | undefined
// The tick's errors already logged: each message once.
const said = new Set<string>()

/** How many rows wait for this session's restart, as the last tick counted them; no read. */
export function ownPendingCount(): number {
  return ownPending
}

/** The rows some live session on this settings file must restart for; none before session.start or with no /proc. */
export async function readPending($: EngineInterface): Promise<Map<string, DeckPending>> {
  if (self === undefined || gatedOff('restart')) return new Map()
  const [sessions, wanted] = await Promise.all([readSessions($, self.dir, self.settings), readWanted($)])
  return pendingRows(DECK_LIST, wanted, sessions, self.pid)
}

/** Notes this process once: its pid, its start capture and its start env, then writes its file. */
async function startApplied($: EngineInterface): Promise<void> {
  // shortcut: no /proc/self/stat (not Linux) writes no file, so the mark never shows; read the pid elsewhere when deck runs there.
  const { pid, ticks } = statOf(await $.fs.read('/proc/self/stat').catch(() => ''))
  if (!Number.isInteger(pid) || pid <= 0) return
  // shortcut: CLK_TCK assumed 100 (Linux default).
  const uptime = Number((await $.fs.read('/proc/uptime').catch(() => '0')).split(' ')[0])
  const startedMs = Date.now() - (uptime - ticks / 100) * 1000
  const home = await $.env.get('HOME')
  if (!home) throw new Error('HOME is not set')
  const dir = `${home}/.cache/claude-deck/applied`
  const made = await runAtRoot($, ['mkdir', '-p', '--', dir])
  if (made.exitCode !== 0) throw new Error(`mkdir ${dir}: ${made.stderr.trim()}`)
  // A /reload-plugins re-ran this module in this same process: an own file it left, whose mtime is
  // not before this process's start, still holds the true capture of start-only values and env.
  const own = parseApplied(await $.fs.read(`${dir}/${pid}.json`).catch(() => undefined))
  const st = own !== undefined && own.pid === pid ? await $.fs.stat(`${dir}/${pid}.json`).catch(() => undefined) : undefined
  const fresh = own !== undefined && own.pid === pid && st !== undefined && st.mtimeMs >= startedMs
  const [settings, environ, live, merged] = await Promise.all([
    settingsPath($),
    $.fs.read('/proc/self/environ').then(parseEnviron, () => ({})),
    liveEnv($),
    $.settings.read(),
  ])
  // An end while the reads ran: no capture, the end itself sees to the file.
  if (ended) return
  self = {
    pid,
    ticks: Number.isInteger(ticks) ? ticks : undefined,
    dir,
    settings,
    captured: Object.fromEntries(START_ONLY_ENV.map(name => [name, fresh ? own.env[name] ?? undefined : live[name]])),
    shell: shellEnv(managedEnvNames(DECK_LIST), environ),
    start: fresh ? own.start : startValues(merged),
  }
  written = ''
  await appliedTick($)
}

/** One tick of this process's file: rewrite it on a change (or when it is gone or a day old), count its own pending rows, sign the others; true when the pane should redraw. */
async function appliedTick($: EngineInterface): Promise<boolean> {
  if (self === undefined) return false
  const me = self
  const own = `${me.pid}.json`
  const entries = await listApplied($, me.dir)
  const mine = entries.find(one => one.name === own)
  // Kept fresh, so no other session's 2-day sweep takes a live session's file.
  if (mine === undefined || Date.now() - mine.mtimeMs > DAY_MS) written = ''
  const file: DeckApplied = { pid: me.pid, ...(me.ticks === undefined ? {} : { ticks: me.ticks }), settings: me.settings, env: appliedEnv(managedEnvNames(DECK_LIST), await liveEnv($), me.captured), shell: me.shell, start: me.start }
  const text = `${JSON.stringify(file)}\n`
  // An end since this tick began removes the file: no write after it.
  if (self !== me) return false
  if (text !== written) {
    // Whole or not at all: another session's read never meets a torn file.
    await writeWhole($, `${me.dir}/${own}`, text)
    written = text
  }
  const count = gatedOff('restart') ? 0 : pendingRows(DECK_LIST, await readWanted($), [file], me.pid).size
  const sign = entries
    .filter(one => one.name !== own)
    .map(one => `${one.name}:${one.mtimeMs}`)
    .sort()
    .join('\n')
  const redraw = count !== ownPending || sign !== dirSign
  ownPending = count
  dirSign = sign
  return redraw
}

/** configTick, and on a reload the status line layout file too: a hand edit of config.json reaches statusline.sh. */
async function layoutTick($: EngineInterface): Promise<boolean> {
  const changed = await configTick($)
  // A failed layout write is said, but the reload still counts: the panel redraws.
  if (changed) await writeLayout($).catch(err => say($, err))
  return changed
}

function say($: EngineInterface, err: unknown): false {
  const text = `deck: the live config: ${err}`
  if (!said.has(text)) {
    said.add(text)
    logError($, text)
  }
  return false
}

/**
 * From session.start, once per process: every 2 s one stat of deck's config file (configTick),
 * this process's applied file, the adopt step (adoptTick) and the pane background (paneBgTick); a reload, a changed own count, another
 * session's changed file or a stored value redraws. A tick still running skips the next.
 */
export async function startConfigWatch($: EngineInterface): Promise<void> {
  ended = false
  if (watch !== undefined) return
  const run = (step: Promise<unknown>): Promise<unknown> => {
    const one = step.finally(() => {
      if (ticking === one) ticking = undefined
    })
    ticking = one
    return one
  }
  watch = $.clock.every(TICK_MS, () => {
    if (ticking !== undefined) return
    void run(
      Promise.all([
        layoutTick($).catch(err => say($, err)),
        appliedTick($).catch(err => say($, err)),
        adoptTick($).catch(err => say($, err)),
        paneBgTick($).catch(err => say($, err)),
      ]).then(steps => {
        // The panel's restart marks (the band's own count, the pane's hints) and adopted values redraw
        // alone; a config change draws its readers itself, by the atom write in loadConfig.
        if (steps.some(Boolean)) bump($, 'panel')
      }),
    )
  })
  await run(startApplied($).catch(err => say($, err)))
}

/** From session.end: a /clear or a resume goes on in this process, so its file stays; any other end stops the watch and removes it. */
export async function endConfigWatch($: EngineInterface, reason: string): Promise<void> {
  if (reason === 'clear' || reason === 'resume') return
  watch?.cancel()
  watch = undefined
  ended = true
  await ticking?.catch(() => undefined)
  const me = self
  self = undefined
  written = ''
  if (me !== undefined) await runAtRoot($, ['rm', '-f', '--', `${me.dir}/${me.pid}.json`]).catch(() => undefined)
}
