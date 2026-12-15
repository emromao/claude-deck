// deck's side of the model economics job (deck/model-econ/): it starts model_econ.py detached at load and
// once an hour (the job's flock and hour stamp keep runs apart), reads extract.json and job.log from
// <claudeDir>/claude-deck/model-econ, and gives the page as a file, a local HTTP server or a publish copy.
// Every path and setting value goes to sh as a positional argument, never into the shell text; the grader's
// key command goes to the job as typed, and deck never runs it, so the key never reaches deck or its env.
import { atom, read } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { DeckConfigValues } from '../types'
import { claudeDir, DEFAULT_CONFIG, isObject } from './config'
import { logError } from './health-log'
import type { ChartMetric } from './model-econ-chart'
import { runAtRoot } from './run'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

export const JOB_EVERY_MS = 3_600_000
/** The grade step's daily cap in input tokens per machine (grade.py CAP_TOKENS). */
export const GRADE_CAP = 500_000
/** The skill the Models tab's Artifact row runs on the publish copy. */
export const ARTIFACT_COMMAND = 'deck:model-econ-artifact'
/** How long startServer waits for the new server's serve.json. */
const SERVE_WAIT_MS = 3_000
const SERVE_POLL_MS = 100
/** `$0` the script, `$@` its arguments: sh returns once the job is forked, its output to /dev/null so no pipe holds the run. */
const DETACHED = 'nohup python3 "$0" "$@" >/dev/null 2>&1 &'

/** One extract point (extract.py `_point`): the means and medians per metric, the AA score `y` (null: table only). */
export type ExtractPoint = {
  id: string
  model: string | null
  family: string
  name: string
  effort: string | null
  label: string
  y: number | null
  n: number
  grades: Record<string, number>
  failed: number
  sub_spend: number
} & Record<`${ChartMetric}_mean` | `${ChartMetric}_median`, number>
export type ExtractKind = {
  points: ExtractPoint[]
  table: ExtractPoint[]
  pareto: Record<ChartMetric, string[]>
  quadrant: Record<ChartMetric, { x: number | null; y: number | null }>
  totals: { tasks: number; spend: number; main_spend: number; sub_spend: number; print_spend: number; undelivered_spend: number; ungraded: number; grade_tokens_today: number }
}
/** extract.json: per range (7d, 30d, 90d, all) and kind (all, main, subagent, claude -p). */
export type Extract = { generated: string; ranges: Record<string, Record<string, ExtractKind>> }

// A declaration, not an arrow: the hooks loader follows $ past an import only into a function declaration.
async function dataDir($: EngineInterface): Promise<string> {
  return `${await claudeDir($)}/claude-deck/model-econ`
}

/** Runs `script` of deck/model-econ with `args` detached; rejects when sh fails. */
async function detach($: EngineInterface, script: string, args: string[]): Promise<void> {
  const ran = await runAtRoot($, ['sh', '-c', DETACHED, `${$.plugin.root}/model-econ/${script}`, ...args])
  if (ran.exitCode !== 0) throw new Error(ran.stderr.trim() || `sh: exit code ${ran.exitCode}`)
}

/** The job's own arguments: its data folder and Claude Code's projects folder. */
async function jobArgs($: EngineInterface): Promise<string[]> {
  return ['--data', await dataDir($), '--projects', `${await claudeDir($)}/projects`]
}

/** The `models.keyCommand` setting as typed; '' when unset or blank (grades off). */
export function keyCommandOf(values: DeckConfigValues): string {
  const value = values['models.keyCommand']
  return typeof value === 'string' && value.trim() !== '' ? value : ''
}

/** Starts the job detached (`force`: past this hour's stamp), with the key command when set; resolves when sh returns, never waits for the job. */
export async function startJob($: EngineInterface, force: boolean): Promise<void> {
  // nohup's fork succeeds even when python3 is missing, so the detached start alone cannot tell.
  const found = await runAtRoot($, ['sh', '-c', 'command -v python3'])
  if (found.exitCode !== 0) throw new Error('python3 not found')
  const command = keyCommandOf((await read($, CONFIG)).values)
  await detach($, 'model_econ.py', [...(await jobArgs($)), ...(force ? ['--force'] : []), ...(command !== '' ? ['--key-command', command] : [])])
}

let watching = false

/** One start now, then one every JOB_EVERY_MS in this process; a failed start goes to the error log. */
export function startModelEconWatch($: EngineInterface): void {
  const start = (): void => void startJob($, false).catch((err: unknown) => logError($, `deck: the model economics job: ${err}`))
  start()
  if (watching) return
  watching = true
  $.clock.every(JOB_EVERY_MS, start)
}

/** A range's kinds as the Models tab iterates them: each kind's points and its pareto lists are arrays. */
function drawable(range: unknown): boolean {
  return (
    isObject(range) &&
    Object.values(range).every(
      kind => isObject(kind) && Array.isArray(kind.points) && kind.points.every(isObject) && (kind.pareto === undefined || (isObject(kind.pareto) && Object.values(kind.pareto).every(Array.isArray))),
    )
  )
}

/** extract.json; undefined when missing, not JSON or not an extract. */
export async function readExtract($: EngineInterface): Promise<Extract | undefined> {
  try {
    const value: unknown = JSON.parse(await $.fs.read(`${await dataDir($)}/extract.json`))
    return isObject(value) && typeof value.generated === 'string' && isObject(value.ranges) && Object.values(value.ranges).every(drawable) ? (value as Extract) : undefined
  } catch {
    return undefined
  }
}

/** job.log's text: `ok …` or `error …`, then a grade skip and the grade errors; '' before the first run. */
export async function jobStatus($: EngineInterface): Promise<string> {
  return $.fs.read(`${await dataDir($)}/job.log`).catch(() => '')
}

/** A count with thousands commas: 1234567 is `1,234,567`. */
const commas = (text: string): string => text.replace(/\B(?=(\d{3})+$)/g, ',')

/** How long ago `thenMs` was at `nowMs`, in whole units: `just now` under a minute or in the future, else min, h (under 48) or d. */
export function relativeAge(thenMs: number, nowMs: number): string {
  const minutes = Math.floor((nowMs - thenMs) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`
}

/**
 * The Models tab's status line from job.log (jobStatus): how long before `nowMs` the run was (relativeAge; a time
 * that does not parse as written), its ungraded count, today's grade tokens against GRADE_CAP (`grades` false:
 * grades off) and the last grade error, or the run's error; a first line in no known shape as it is. With `grades`
 * (a key command set) a grade skip is the last error, not the tokens. The `grade batch:` line is a state, not an error.
 */
export function statusText(log: string, grades: boolean, nowMs: number): string {
  const off = 'grades off: no API key'
  const [line = '', ...later] = log.split('\n').filter(one => one !== '' && !one.startsWith('grade batch: '))
  if (line === '') return grades ? 'no run yet' : `no run yet · ${off}`
  const [word, time = '', ...rest] = line.split(' ')
  if (word !== 'ok' && word !== 'error') return line
  const at = Date.parse(time)
  const when = `last run ${Number.isNaN(at) ? `${time.slice(0, 10)} ${time.slice(11, 16)} UTC` : relativeAge(at, nowMs)}`
  if (word === 'error') return `${when} · last error: ${rest.join(' ')}`
  const field = (name: string): string => new RegExp(`(?:^| )${name}=(\\d+)`).exec(line)?.[1] ?? '0'
  const skip = later.find(one => one.startsWith('grade skipped: '))
  const lastError = later.filter(one => grades || one !== skip).at(-1)
  const tokens = `tokens today ${commas(field('tokens_today'))} / ${commas(String(GRADE_CAP))}`
  const parts = [when, `ungraded ${field('ungraded')}`, grades ? (skip === undefined ? tokens : undefined) : off, lastError && `last error: ${lastError}`]
  return parts.filter(Boolean).join(' · ')
}

/** model-econ.html's path; opened too where an opener can show it (`open` on macOS, `xdg-open` with a display). */
export async function openHtml($: EngineInterface): Promise<string> {
  const path = `${await dataDir($)}/model-econ.html`
  const system = (await runAtRoot($, ['uname', '-s']).catch(() => undefined))?.stdout.trim()
  const display = (await $.env.get('DISPLAY')) || (await $.env.get('WAYLAND_DISPLAY'))
  const opener = system === 'Darwin' ? 'open' : display ? 'xdg-open' : undefined
  // A missing or failing opener still gives the path.
  if (opener !== undefined) await runAtRoot($, [opener, path]).catch(() => undefined)
  return path
}

/** serve.json's url and pid; undefined when missing or misshapen. */
async function readServe($: EngineInterface, path: string): Promise<{ url: string; pid: number } | undefined> {
  try {
    const value: unknown = JSON.parse(await $.fs.read(path))
    return isObject(value) && typeof value.url === 'string' && typeof value.pid === 'number' ? { url: value.url, pid: value.pid } : undefined
  } catch {
    return undefined
  }
}

/** Starts serve.py on the page detached, bound to `bind`; the URL from the serve.json of a pid other than the one before. */
export async function startServer($: EngineInterface, bind: string): Promise<string> {
  const data = await dataDir($)
  const html = `${data}/model-econ.html`
  if (!(await $.fs.exists(html))) throw new Error(`no ${html} yet: the job has not written the page`)
  const file = `${data}/serve.json`
  const before = (await readServe($, file))?.pid
  // --bind=: a bind that starts with '-' stays the option's value.
  await detach($, 'serve.py', [html, `--bind=${bind}`])
  const until = (await $.clock.now()) + SERVE_WAIT_MS
  for (;;) {
    const found = await readServe($, file)
    if (found !== undefined && found.pid !== before) return found.url
    if ((await $.clock.now()) >= until) throw new Error(`the page server wrote no ${file} in ${SERVE_WAIT_MS / 1000} s`)
    await $.clock.sleep(SERVE_POLL_MS)
  }
}

/** Starts the page server (startServer): its URL and, bound to 127.0.0.1, the `scp` line another machine fetches the page through (fleet sshd allows no forwarding; the page is one self-contained file). */
export async function serveLines($: EngineInterface, bind: string): Promise<string[]> {
  const url = await startServer($, bind)
  if (bind !== '127.0.0.1') return [url]
  const user = (await $.env.get('USER')) || '<user>'
  const host = (await runAtRoot($, ['uname', '-n']).catch(() => undefined))?.stdout.trim() || '<host>'
  return [url, `scp ${user}@${host}:${await dataDir($)}/model-econ.html .`]
}

/** Writes model-econ.publish.html (the page without grade reasons) through the job's --publish-copy; its path. */
export async function publishCopy($: EngineInterface): Promise<string> {
  const ran = await runAtRoot($, ['python3', `${$.plugin.root}/model-econ/model_econ.py`, ...(await jobArgs($)), '--publish-copy'])
  if (ran.exitCode !== 0) throw new Error(ran.stderr.trim() || `model_econ.py --publish-copy: exit code ${ran.exitCode}`)
  return `${await dataDir($)}/model-econ.publish.html`
}
