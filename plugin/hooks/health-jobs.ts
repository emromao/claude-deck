// The health check of deck's detached timer jobs: the model economics job, its grade step and the script
// suggestions scan. A job that fails or never starts shows nothing by itself, so its last success is judged here.
import type { EngineInterface } from 'claude-code'

import { isObject } from './config'
import type { HealthCheck } from './health-checks'
import { JOB_EVERY_MS, relativeAge } from './model-econ'
import { EVERY_MS, readScanTime } from './script-suggest'

const HOUR_MS = 3_600_000

type JobKey = 'job' | 'grade' | 'scan'
/** Each job's last success in epoch ms; undefined: none yet. */
export type LastSuccess = Partial<Record<JobKey, number>>
export type JobInputs = {
  now: number; dir: string; gradeOn: boolean; last: LastSuccess
  previous?: { time: number; late?: Record<string, number> }
}

const MODEL_LOG = 'model-econ/job.log'
// The grade step's grace: a batch can take 24 h.
const JOBS: readonly { key: JobKey; name: string; every: number; grace: number; file: string }[] = [
  { key: 'job', name: 'model economics', every: JOB_EVERY_MS, grace: 3 * HOUR_MS, file: MODEL_LOG },
  { key: 'grade', name: 'grading', every: JOB_EVERY_MS, grace: 24 * HOUR_MS, file: MODEL_LOG },
  { key: 'scan', name: 'script scan', every: EVERY_MS, grace: 3 * HOUR_MS, file: 'script-suggest.err' },
]

/** An overdue job's part of the fact. */
function overdueText(name: string, last: number | undefined, now: number): string {
  if (last === undefined) return `${name}: no success yet`
  if (last > now) return `${name}: last success is in the future (clock set back)`
  return `${name}: no success for ${relativeAge(last, now).replace(' ago', '')}`
}

/**
 * jobs.overdue: no On job has been due for its grace. `late` is the time with a session open since each job
 * became due, kept from run to run: the jobs run only while a session is open, so the age of the last success
 * alone would warn after a night or a holiday. One step adds 1 h at most, as no run tells how long the gap was shut.
 */
export function jobsCheck({ now, dir, gradeOn, last, previous }: JobInputs): { check: HealthCheck; late: Record<string, number> } {
  const id = 'jobs.overdue'
  const isOn = (key: JobKey): boolean => key !== 'grade' || gradeOn
  const step = previous === undefined ? 0 : Math.min(Math.max(now - previous.time, 0), HOUR_MS)
  const late: Record<string, number> = {}
  for (const { key, every } of JOBS) {
    const at = last[key]
    const isDue = at === undefined || at > now || now >= at + every
    if (isOn(key) && isDue) late[key] = (previous?.late?.[key] ?? 0) + step
  }
  const overdue = JOBS.filter(one => (late[one.key] ?? 0) >= one.grace)
  if (overdue.length === 0) {
    const ages = JOBS.map(({ key, name }) => {
      const at = last[key]
      return `${name} ${!isOn(key) ? 'Off' : at === undefined ? 'never' : relativeAge(at, now)}`
    })
    return { check: { id, status: 'pass', fact: ages.join(' · '), cause: '', fix: '' }, late }
  }
  const check: HealthCheck = {
    id,
    status: 'problem',
    fact: overdue.map(one => overdueText(one.name, last[one.key], now)).join('; '),
    cause: 'the job is On, and its runs fail or never start',
    fix: [...new Set(overdue.map(one => `see ${dir}/claude-deck/${one.file}`))].join('; '),
    ignoreKey: `overdue: ${overdue.map(one => one.name).join(', ')}`,
  }
  return { check, late }
}

/** The last successes: success.json of the model economics job, and the script scan's own time. */
export async function readLastSuccess($: EngineInterface, dir: string): Promise<LastSuccess> {
  const [text, scan] = await Promise.all([$.fs.read(`${dir}/claude-deck/model-econ/success.json`).catch(() => ''), readScanTime($)])
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    // Missing or not JSON: no success yet.
  }
  const time = (key: JobKey): number | undefined => (isObject(value) && typeof value[key] === 'number' ? value[key] : undefined)
  return { job: time('job'), grade: time('grade'), scan }
}
