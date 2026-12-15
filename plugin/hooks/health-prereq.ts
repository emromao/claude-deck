// The health checks of what deck needs around it (bash, python3, grep -P and /proc) and of its own logs (recent errors, log sizes, hook exits). Each process run is capped at
// 5 s, and a run that rejects (no such command, or the cap passed) counts as missing.
import type { EngineInterface } from 'claude-code'

import type { DeckConfigValues } from '../types'
import { claudeDir, isObject } from './config'
import type { HealthCheck } from './health-checks'
import { healthDir } from './health-log'
import { hookOn } from './hooks-tab'
import { runAtRoot } from './run'
import { grepWithP } from './transcript'

export const LOG_BAR = 3_145_728 // 75% of the 4 MiB read cap
export const PYTHON_HOOKS = ['sharedCheckout', 'updateCheck', 'modelNotes', 'syntaxCheck', 'subagentDeny', 'finishLine', 'researchGate', 'searchFirst', 'localTime']

const RUN_MS = 5000
const MIB = 1_048_576
const HEALTH_LOGS: readonly string[] = ['errors.jsonl', 'hook-exits.jsonl']
const EXIT_CAUSES: Record<number, string> = { 127: '127: python3 not found', 1: '1: the script crashed' }

type Run = { exitCode: number; stdout: string; stderr: string }

/** One capped run at `/`; undefined when it rejects. */
function run($: EngineInterface, argv: readonly string[]): Promise<Run | undefined> {
  return runAtRoot($, argv, { timeoutMs: RUN_MS }).catch(() => undefined)
}

const pass = (id: string, fact: string): HealthCheck => ({ id, status: 'pass', fact, cause: '', fix: '' })

/** The JSON objects among `text`'s lines; a torn or non-JSON line is skipped. */
function objects(text: string): Record<string, unknown>[] {
  return text.split('\n').flatMap(line => {
    try {
      const value: unknown = JSON.parse(line)
      return isObject(value) ? [value] : []
    } catch {
      return []
    }
  })
}

/** prereq.bash: the status line's bash is 4.3 or newer, as statusline.sh's guard; Off, nothing runs. */
export async function bashCheck($: EngineInterface, values: DeckConfigValues): Promise<HealthCheck> {
  const id = 'prereq.bash'
  if (values['status.enabled'] !== true) return pass(id, 'status line Off')
  const ran = await run($, ['bash', '-c', 'echo "${BASH_VERSINFO[0]}.${BASH_VERSINFO[1]}"'])
  const version = ran?.exitCode === 0 ? /^(\d+)\.(\d+)$/.exec(ran.stdout.trim()) : null
  if (version !== null && Number(version[1]) * 1000 + Number(version[2]) >= 4003) return pass(id, `bash ${version[0]}`)
  const fact = version === null ? 'bash not found' : `bash ${version[0]}`
  return { id, status: 'problem', fact, cause: 'the status line needs bash 4.3 or newer', fix: 'macOS: brew install bash' }
}

/** prereq.python: python3 is 3.8 or newer while a Python hook is On; none On, nothing runs. */
export async function pythonCheck($: EngineInterface, values: DeckConfigValues): Promise<HealthCheck> {
  const id = 'prereq.python'
  const on = PYTHON_HOOKS.filter(name => hookOn(values, name))
  if (on.length === 0) return pass(id, 'no Python hook On')
  const ran = await run($, ['python3', '-c', 'import sys; print("%d.%d" % sys.version_info[:2])'])
  const version = ran?.exitCode === 0 ? /^(\d+)\.(\d+)$/.exec(ran.stdout.trim()) : null
  if (version !== null && Number(version[1]) * 1000 + Number(version[2]) >= 3008) return pass(id, `python3 ${version[0]}`)
  const fact = version === null ? 'python3 not found' : `python3 ${version[0]}`
  return { id, status: 'problem', fact, cause: `the On hooks need python3 3.8 or newer: ${on.join(', ')}`, fix: 'install python3 3.8 or newer' }
}

/** prereq.grep: grep or ggrep reads -P, for the transcript reads. */
export async function grepCheck($: EngineInterface): Promise<HealthCheck> {
  const id = 'prereq.grep'
  const bin = await grepWithP(argv => runAtRoot($, argv, { timeoutMs: RUN_MS }))
  if (bin !== null) return pass(id, `grep -P works: ${bin}`)
  return { id, status: 'problem', fact: 'neither grep nor ggrep reads -P', cause: 'the transcript reads need grep -P', fix: 'brew install grep' }
}

/** prereq.proc: /proc/meminfo reads while the CPU and RAM card is On. */
export async function procCheck($: EngineInterface, values: DeckConfigValues): Promise<HealthCheck> {
  const id = 'prereq.proc'
  if (values['layout.loadCard'] === false) return pass(id, 'CPU and RAM card Off')
  const read = await $.fs.read('/proc/meminfo').then(() => true, () => false)
  if (read) return pass(id, '/proc/meminfo reads')
  return { id, status: 'problem', fact: '/proc/meminfo does not read', cause: 'the CPU and RAM card reads /proc (Linux only)', fix: 'turn the CPU and RAM card Off' }
}

/** The error log's entries with an area, timed within `intervalMin` minutes of `now`, in file order. */
export function recentErrors(text: string, now: number, intervalMin: number): { time: string; area: string; message: string }[] {
  // The interval row may hold a non-number: 60 minutes then.
  const since = now - (Number.isFinite(intervalMin) ? intervalMin : 60) * 60_000
  return objects(text).flatMap(line => {
    const time = typeof line.time === 'string' ? Date.parse(line.time) : NaN
    return typeof line.area === 'string' && time >= since ? [{ time: line.time as string, area: line.area, message: String(line.message ?? '') }] : []
  })
}

/** errors.recent: the error log's lines timed within `intervalMin` minutes of `now`, counted by area. */
export function errorsCheck(text: string, now: number, intervalMin: number): HealthCheck {
  const id = 'errors.recent'
  const counts = new Map<string, number>()
  for (const { area } of recentErrors(text, now, intervalMin)) counts.set(area, (counts.get(area) ?? 0) + 1)
  const total = [...counts.values()].reduce((sum, n) => sum + n, 0)
  if (total === 0) return pass(id, 'no deck error in the last interval')
  const kinds = [...counts].map(([area, n]) => `${area} ×${n}`).join(', ')
  return { id, status: 'problem', fact: `${total} error${total === 1 ? '' : 's'}: ${kinds}`, cause: 'deck logged errors in the last interval', fix: 'see the areas named; errors.jsonl in the health folder has each message', ignoreKey: `errors in: ${[...counts.keys()].join(', ')}` }
}

/** logs.size: each log deck reads whole stays at or under LOG_BAR; the folder totals are info. */
export function logsCheck(files: { path: string; size: number }[]): HealthCheck {
  const id = 'logs.size'
  const mib = (bytes: number) => `${(bytes / MIB).toFixed(1)} MiB`
  const totals = new Map<string, number>()
  for (const one of files) {
    const folder = one.path.slice(0, one.path.lastIndexOf('/'))
    const name = folder.slice(folder.lastIndexOf('/') + 1)
    totals.set(name, (totals.get(name) ?? 0) + one.size)
  }
  const folders = `folders: ${[...totals].map(([name, size]) => `${name} ${mib(size)}`).join(', ') || 'none'}`
  const over = files.filter(one => one.size > LOG_BAR)
  if (over.length === 0) return pass(id, `every log under ${mib(LOG_BAR)}; ${folders}`)
  const short = (one: { path: string }) => one.path.split('/').slice(-2).join('/')
  const named = over.map(one => `${short(one)} ${mib(one.size)}`).join(', ')
  return {
    id,
    status: 'problem',
    fact: `${over.length} over ${mib(LOG_BAR)}: ${named}; ${folders}`,
    cause: 'deck reads each of these files whole, and a read stops at 4 MiB',
    fix: "keep each file's newest half of its lines",
    ignoreKey: over.map(short).join(', '),
  }
}

/** hooks.exit: each hook's last recorded exit is 0 or 2 (an intended block); a hook switched Off now is not judged. */
export function exitsCheck(text: string, values: DeckConfigValues): HealthCheck {
  const id = 'hooks.exit'
  const last = new Map<string, number>()
  for (const line of objects(text)) {
    if (typeof line.hook === 'string' && typeof line.exit === 'number') last.set(line.hook, line.exit)
  }
  const failed = [...last].filter(([hook, exit]) => exit !== 0 && exit !== 2 && hookOn(values, hook))
  if (failed.length === 0) return pass(id, 'no hook On ended in error')
  return {
    id,
    status: 'problem',
    fact: failed.map(([hook, exit]) => `${hook} exit ${exit}`).join(', '),
    cause: [...new Set(failed.map(([, exit]) => EXIT_CAUSES[exit] ?? `exit ${exit}`))].join('; '),
    fix: 'turn the hook Off, or fix its cause',
  }
}

/** The error log's last 1000 lines, the hook exits' last 500, and the size of each log deck reads whole, of every session. */
export async function readLogFacts($: EngineInterface): Promise<{ errors: string; exits: string; files: { path: string; size: number }[] }> {
  const [dir, home, health] = await Promise.all([claudeDir($), $.env.get('HOME'), healthDir($)])
  const tail = (lines: number, file: string) => run($, ['tail', '-n', String(lines), file]).then(ran => ran?.stdout ?? '')
  const folders = [...(home ? [`${home}/.cache/claude-deck/turns`, `${home}/.cache/claude-deck/metrics`] : []), `${dir}/claude-deck/economy`, health]
  const [errors, exits, ...lists] = await Promise.all([
    tail(1000, `${health}/errors.jsonl`),
    tail(500, `${health}/hook-exits.jsonl`),
    ...folders.map(folder =>
      $.fs.list(folder).then(
        entries => entries
          .filter(one => one.kind === 'file' && one.name.endsWith('.jsonl') && (folder !== health || HEALTH_LOGS.includes(one.name)))
          .map(one => ({ path: `${folder}/${one.name}`, size: one.size })),
        () => [],
      ),
    ),
  ])
  return { errors, exits, files: lists.flat() }
}
