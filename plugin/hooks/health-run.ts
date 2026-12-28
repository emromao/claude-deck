// The shared health run: one result per Claude folder, <dir>/claude-deck/health/health.json, written by
// the session that takes the lock.d lock once the file is older than the interval. Every session ticks
// each minute, reads the file when its mtime changes, and draws its problems from module state only.
import { atom, read } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { DeckConfigValues } from '../types'
import { DEFAULT_CONFIG, isObject } from './config'
import { TRIM_SH } from './economy'
import { agentsModelCheck, codeModeCheck, configCheck, forcedCheck, frameHoldCheck, installCheck, keysCheck, leaderCheck, modelPricesCheck, modelTableCheck, readInputs } from './health-checks'
import type { HealthCheck } from './health-checks'
import { jobsCheck, readLastSuccess } from './health-jobs'
import { healthDir, logError } from './health-log'
import { errorsCheck, exitsCheck, grepCheck, logsCheck, procCheck, pythonCheck, readLogFacts } from './health-prereq'
import { keyCommandOf } from './model-econ'
import { mainAnswered } from './pin'
import { bump } from './redraw'
import { ensureDir, runAtRoot, withFileLock, writeWhole } from './run'
import { parseObject } from './settings-file'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

export const HEALTH_TICK_MS = 60_000
export const LOCK_STALE_MS = 120_000

// The health logs each run cuts to their newest HEALTH_LOG_LINES lines: a hook-exits line is ~65 B,
// an errors or unread-commands line a few hundred, so all stay far under logs.size's LOG_BAR.
// shortcut: a line appended between the trim's tail and its mv is lost; the trim takes ms once per run.
const HEALTH_LOGS: readonly string[] = ['hook-exits.jsonl', 'errors.jsonl', 'unread-commands.jsonl']
const HEALTH_LOG_LINES = 5000

/** `root`: the plugin root of the session that wrote it; `late`: jobs.overdue's count per timer job in ms (none from an older release). */
export type HealthResult = { time: number; checks: HealthCheck[]; lastPass: Record<string, number>; late?: Record<string, number>; root: string }
export type HealthRow = { key: string; label: string; cell: string; hint: string; check: HealthCheck }
type Outcome = 'off' | 'stale' | 'fresh' | 'busy' | 'ran'

// The checks that judge the writing session's own release ($.plugin.root): another release's session
// shows them, never counts or fixes them.
// shortcut: prereq.python, prereq.grep depend on PATH but count as
// machine-wide; a session with another PATH shows the writer's view until the next run.
const BY_ROOT: readonly string[] = ['install.version']
const LABELS: Record<string, string> = {
  'install.version': 'Install',
  'config.parse': 'Config file',
  'codemode.gate': 'Code Mode',
  'keys.text': 'Text keys',
  'keys.chat': 'Chat keys',
  'keys.leader': 'Leader keys',
  'forced.rows': 'Forced rows',
  'agents.models': 'Agent models',
  'model.table': 'Model table',
  'model.prices': 'Model prices',
  'engine.patch': 'Frame hold',
  'prereq.python': 'python3',
  'prereq.grep': 'grep -P',
  'prereq.proc': '/proc',
  'errors.recent': 'Errors',
  'logs.size': 'Log sizes',
  'hooks.exit': 'Hook exits',
  'jobs.overdue': 'Timer jobs',
}
const CELLS: Record<string, string> = { pass: 'ok', problem: 'problem', info: 'info' }

// The last health.json this process read (undefined: none, bad, or the switch Off), its mtime, and this session's root.
let kept: HealthResult | undefined
let keptMtime: number | undefined
let ownRoot: string | undefined
// The deck version this process loaded, and the one on disk at the last 'stale' tick: the install
// replaces a release in place, so the root alone cannot tell an old session from a new one.
let ownVersion: string | undefined
let installedVersion: string | undefined
// This session's install.version problem while it runs an older release than the installed one.
let stale: HealthCheck | undefined
// The problems the operator hid, from <healthDir>/ignored.json: one matches a check by id and fact
// (its ignoreKey when it has one).
let ignored: { id: string; fact: string }[] = []
let watching = false
let ticking = false

/** The interval row in ms; a non-number counts as 60 minutes. */
function intervalMs(values: DeckConfigValues): number {
  const minutes = Number(values['health.intervalMin'])
  return (Number.isFinite(minutes) ? minutes : 60) * 60_000
}

const isCheck = (one: unknown): boolean =>
  isObject(one) && ['id', 'status', 'fact', 'cause', 'fix'].every(key => typeof one[key] === 'string') && (one.ignoreKey === undefined || typeof one.ignoreKey === 'string')

/** What an Ignore of `check` keeps and matches: its ignoreKey, else its fact. */
const ignoreFact = (check: HealthCheck): string => check.ignoreKey ?? check.fact

/** A health.json's text as a result; a torn, empty, non-JSON or misshapen file is undefined. */
function parseResult(text: string | undefined): HealthResult | undefined {
  try {
    const value: unknown = JSON.parse(text ?? '')
    if (isObject(value) && typeof value.time === 'number' && Array.isArray(value.checks) && value.checks.every(isCheck) && isObject(value.lastPass) && typeof value.root === 'string') {
      const late = Object.fromEntries(Object.entries(isObject(value.late) ? value.late : {}).filter(([, ms]) => typeof ms === 'number'))
      return { ...value, late } as HealthResult
    }
  } catch {
    // Not JSON: no result.
  }
  return undefined
}

/** Every check in parallel, in the spec table's order; a check that throws is a problem. `lastPass` and `late` carry the previous one's. */
export async function runChecks($: EngineInterface, previous?: HealthResult): Promise<HealthResult> {
  const time = await $.clock.now()
  const inputs = readInputs($)
  const values = async () => (await inputs).values
  const facts = readLogFacts($)
  // Called at once, so each await below holds a handler on `inputs` and `facts` before they can reject.
  const guard = async (id: string, check: () => HealthCheck | Promise<HealthCheck>): Promise<HealthCheck> => {
    try {
      return await check()
    } catch (err) {
      return { id, status: 'problem', fact: `check failed: ${err instanceof Error ? err.message : String(err)}`, cause: '', fix: '' }
    }
  }
  let late = previous?.late
  const checks = await Promise.all([
    guard('install.version', async () => installCheck(await inputs)),
    guard('config.parse', async () => configCheck(await inputs, previous?.lastPass['config.parse'], previous?.time)),
    guard('codemode.gate', async () => codeModeCheck(await inputs)),
    guard('keys.text', async () => keysCheck(await inputs, 'text')),
    guard('keys.chat', async () => keysCheck(await inputs, 'chat')),
    guard('keys.leader', async () => leaderCheck(await inputs)),
    guard('forced.rows', () => forcedCheck($)),
    guard('agents.models', async () => agentsModelCheck($, await values())),
    guard('model.table', () => modelTableCheck(mainAnswered())),
    guard('model.prices', async () => modelPricesCheck((await inputs).drift)),
    guard('engine.patch', async () => frameHoldCheck($, await values())),
    guard('prereq.python', async () => pythonCheck($, await values())),
    guard('prereq.grep', () => grepCheck($)),
    guard('prereq.proc', async () => procCheck($, await values())),
    guard('errors.recent', async () => {
      const inp = await inputs
      return errorsCheck((await facts).errors, inp.now, Number(inp.values['health.intervalMin']))
    }),
    guard('logs.size', async () => logsCheck((await facts).files)),
    guard('hooks.exit', async () => exitsCheck((await facts).exits, await values())),
    guard('jobs.overdue', async () => {
      const inp = await inputs
      const got = jobsCheck({ now: time, dir: inp.dir, gradeOn: keyCommandOf(inp.values) !== '', last: await readLastSuccess($, inp.dir), previous })
      late = got.late
      return got.check
    }),
  ])
  const lastPass = { ...previous?.lastPass }
  for (const one of checks) if (one.status === 'pass') lastPass[one.id] = time
  return { time, checks, lastPass, late, root: $.plugin.root }
}

/** The version in this release's manifest; a missing or bad one is undefined. */
async function manifestVersion($: EngineInterface): Promise<string | undefined> {
  const version = parseObject(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`).catch(() => undefined))?.version
  return typeof version === 'string' ? version : undefined
}

/**
 * Takes the lock: `mkdir lock.d`, else a lock.d older than LOCK_STALE_MS (its holder died) is removed and
 * made once more. shortcut: two sessions that see the same stale lock in the same instant may both run;
 * both write a whole file, so nothing breaks.
 */
async function takeLock($: EngineInterface, lock: string, age: (path: string) => Promise<number | undefined>): Promise<boolean> {
  if ((await runAtRoot($, ['mkdir', lock])).exitCode === 0) return true
  const held = await age(lock)
  if (held === undefined || held <= LOCK_STALE_MS) return false
  await runAtRoot($, ['rmdir', lock])
  return (await runAtRoot($, ['mkdir', lock])).exitCode === 0
}

/**
 * One tick: Off → 'off' (an atom read, no I/O); the installed version no longer this process's own
 * → 'stale' (no lock, no write: its tables are old); a health.json younger than the interval → 'fresh'
 * (`force` skips this test only); the lock held elsewhere → 'busy'; else the checks run and
 * health.json is written whole under the lock → 'ran'.
 */
export async function tickOnce($: EngineInterface, run?: (previous?: HealthResult) => Promise<HealthResult>, force = false): Promise<Outcome> {
  const { values } = await read($, CONFIG)
  if (values['health.check'] === false) return 'off'
  if (ownVersion !== undefined) {
    const disk = await manifestVersion($)
    if (disk !== undefined && disk !== ownVersion) {
      installedVersion = disk
      return 'stale'
    }
  }
  const dir = await healthDir($)
  await ensureDir($, dir)
  const file = `${dir}/health.json`
  const lock = `${dir}/lock.d`
  const now = await $.clock.now()
  const age = async (path: string) => {
    const found = await $.fs.stat(path).catch(() => undefined)
    return found === undefined ? undefined : now - found.mtimeMs
  }
  const fresh = async () => {
    if (force) return false
    const ms = await age(file)
    return ms !== undefined && ms < intervalMs(values)
  }
  if (await fresh()) return 'fresh'
  if (!(await takeLock($, lock, age))) return 'busy'
  try {
    // Another session may have written it between the first look and the lock.
    if (await fresh()) return 'fresh'
    // Under the lock, so one session cuts the shared logs, before logs.size reads their sizes.
    for (const name of HEALTH_LOGS) {
      const ran = await runAtRoot($, ['sh', ...TRIM_SH, `${dir}/${name}`, String(HEALTH_LOG_LINES)]).catch((err: unknown) => ({ exitCode: -1, stderr: String(err) }))
      if (ran.exitCode !== 0) logError($, `deck: the health log trim: ${name}: ${ran.stderr.trim() || `exit code ${ran.exitCode}`}`)
    }
    const previous = parseResult(await $.fs.read(file).catch(() => undefined))
    // A test's `run` takes no $: the hooks loader refuses a $ passed to a parameter.
    await writeWhole($, file, JSON.stringify(await (run === undefined ? runChecks($, previous) : run(previous))))
    return 'ran'
  } finally {
    await runAtRoot($, ['rmdir', lock]).catch(() => undefined)
  }
}

/** The ids healthProblems gives, as one string to compare. */
const problemIds = (): string => healthProblems().map(one => one.id).join(',')

/** Keeps `result` read at `mtime`; a bump of the panel when the problem ids changed. */
function keep($: EngineInterface, result: HealthResult | undefined, mtime: number | undefined): void {
  const before = problemIds()
  kept = result
  keptMtime = mtime
  if (problemIds() !== before) bump($, 'panel')
}

/** ignored.json's entries; a missing or bad file is none. */
async function readIgnored($: EngineInterface, dir: string): Promise<{ id: string; fact: string }[]> {
  try {
    const value: unknown = JSON.parse(await $.fs.read(`${dir}/ignored.json`))
    if (Array.isArray(value)) return value.filter((one): one is { id: string; fact: string } => isObject(one) && typeof one.id === 'string' && typeof one.fact === 'string')
  } catch {
    // Missing or not JSON: none.
  }
  return []
}

/**
 * tickOnce, then ignored.json read, and health.json read again only when its mtime changed; 'off' clears
 * the kept result. The first tick with a readable manifest sets this process's own version.
 */
async function tickAndKeep($: EngineInterface, force = false): Promise<Outcome> {
  ownRoot = $.plugin.root
  ownVersion ??= await manifestVersion($)
  const outcome = await tickOnce($, undefined, force)
  if (outcome === 'off') {
    if (stale !== undefined) bump($, 'panel')
    stale = undefined
    keep($, undefined, undefined)
    return outcome
  }
  const dir = await healthDir($)
  const before = problemIds()
  stale = outcome === 'stale'
    ? { id: 'install.version', status: 'problem', fact: `this session runs deck ${ownVersion}, the installed deck is ${installedVersion}`, cause: 'deck was updated after this session started', fix: 'restart this session' }
    : undefined
  ignored = await readIgnored($, dir)
  if (problemIds() !== before) bump($, 'panel')
  const file = `${dir}/health.json`
  const mtime = (await $.fs.stat(file).catch(() => undefined))?.mtimeMs
  if (mtime !== keptMtime) keep($, parseResult(await $.fs.read(file).catch(() => undefined)), mtime)
  return outcome
}

/**
 * From session.start: a tick now (the session start's read), then one every HEALTH_TICK_MS in this
 * process; a tick still running skips the next. While Off a tick reads the atom only.
 */
export function startHealthWatch($: EngineInterface): void {
  const tick = (): void => {
    if (ticking) return
    ticking = true
    void tickAndKeep($)
      .catch((err: unknown) => logError($, `deck: the health check: ${err}`))
      .finally(() => {
        ticking = false
      })
  }
  tick()
  if (watching) return
  watching = true
  $.clock.every(HEALTH_TICK_MS, tick)
}

/** Check again: a health run now, also over a fresh health.json, then its result kept and the panel
 *  redrawn; another session's run under way, or a stale session, is one toast (the minute tick reads its file). */
export async function checkAgain($: EngineInterface): Promise<void> {
  const outcome = await tickAndKeep($, true)
  if (outcome === 'busy') {
    $.ui.toast('deck: a health run is already on the way')
    return
  }
  if (outcome === 'stale' && stale !== undefined) {
    $.ui.toast(`deck: ${stale.fact}: ${stale.fix}`)
    return
  }
  bump($, 'panel')
}

/** Ignore (on) or Unignore (off) the kept result's check `id` with its fact: ignored.json written whole, then the redraw. */
async function setIgnored($: EngineInterface, id: string, on: boolean): Promise<void> {
  const found = kept?.checks.find(one => one.id === id)
  if (found === undefined) return
  const dir = await healthDir($)
  const file = `${dir}/ignored.json`
  // Read again first, under the file's lock: another session may have written an entry since this
  // one's last tick, and its write cannot land between this read and this write.
  ignored = await withFileLock($, `${file}.lock.d`, async mine => {
    const rest = (await readIgnored($, dir)).filter(one => one.id !== id || one.fact !== ignoreFact(found))
    const next = on ? [...rest, { id, fact: ignoreFact(found) }] : rest
    await writeWhole($, file, JSON.stringify(next), mine)
    return next
  })
  bump($, 'panel')
}

export async function ignoreCheck($: EngineInterface, id: string): Promise<void> {
  await setIgnored($, id, true)
}

export async function unignoreCheck($: EngineInterface, id: string): Promise<void> {
  await setIgnored($, id, false)
}

/** Whether the operator ignored `check`: an entry with its id and fact (its ignoreKey when it has one). */
export const isIgnored = (check: HealthCheck): boolean => ignored.some(one => one.id === check.id && one.fact === ignoreFact(check))

/** Whether this session judges `check` of `result`: a check of BY_ROOT only when this session's release wrote it. */
const judged = (result: HealthResult, check: HealthCheck): boolean => result.root === ownRoot || !BY_ROOT.includes(check.id)

/** The kept result's problems this session counts, a stale session's install.version first in place of the kept one; no read. */
export function healthProblems(): HealthCheck[] {
  const result = kept
  const problems = result === undefined ? [] : result.checks.filter(one => one.status === 'problem' && judged(result, one) && !isIgnored(one))
  return stale === undefined ? problems : [stale, ...problems.filter(one => one.id !== 'install.version')]
}

/** The warning line above the prompt; undefined for none. */
export function healthLine(problems: readonly HealthCheck[]): string | undefined {
  if (problems.length === 0) return undefined
  const n = problems.length
  return `deck: ${n} health problem${n === 1 ? '' : 's'} (${problems.map(one => one.id).join(', ')}); see deck menu › health`
}

/** The last health.json this process read; undefined when none, a bad one, or Off. */
export function lastHealth(): HealthResult | undefined {
  return kept
}

/**
 * The health tab's Deck rows, one per check: cell ok / problem / info, hint `<fact> · <fix>` for a
 * problem, else the fact. A check of BY_ROOT that another release wrote is info; forced.rows is
 * the writing session's view; an ignored problem's cell is ignored, its hint `<fact> · ignored`; a stale
 * session's Install row is stale, its hint `<fact> · <fix>`.
 */
export function deckRows(result: HealthResult | undefined): HealthRow[] {
  if (result === undefined) return [{ key: 'health-deck', label: 'Deck', cell: '…', hint: '', check: { id: 'deck', status: 'info', fact: '', cause: '', fix: '' } }]
  return result.checks.map(found => {
    if (stale !== undefined && found.id === 'install.version') {
      return { key: `health-deck-${found.id}`, label: LABELS[found.id] ?? found.id, cell: 'stale', hint: `${stale.fact} · ${stale.fix}`, check: stale }
    }
    const own = judged(result, found)
    const check: HealthCheck = own ? found : { ...found, status: 'info' }
    const off = check.status === 'problem' && isIgnored(check)
    const hint = !own
      ? 'judged by another deck release'
      : off
        ? `${check.fact} · ignored`
        : check.id === 'forced.rows'
          ? `${check.fact} · the view of the session that ran the check`
          : check.status === 'problem'
            ? [check.fact, check.fix].filter(one => one !== '').join(' · ')
            : check.fact
    return { key: `health-deck-${check.id}`, label: LABELS[check.id] ?? check.id, cell: off ? 'ignored' : (CELLS[check.status] ?? check.status), hint, check }
  })
}
